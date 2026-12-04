import { createHash } from 'node:crypto';
import { hasB3PersistenceProof } from './b3-persisted-click-receipt.mjs';

// Only activation is shared. Each consumer still verifies its own recording,
// process/window incarnation, exact trace parent, terminal and clock bounds.
export function hasBoundActivation({ activation, sessionId, attempt, events, anchor }) {
  if (activation != null) {
    const ids = activation.clientIds;
    if (
      !['driver-click-user-row-v1', 'driver-click-persisted-user-v1'].includes(activation.kind) ||
      activation.attempt !== attempt ||
      typeof sessionId !== 'string' || !sessionId ||
      activation.sessionId !== sessionId ||
      activation.clicks !== 1 || activation.routeMatches !== true ||
      activation.candidateCount !== 1 || !Array.isArray(ids) || ids.length !== 1 ||
      typeof ids[0] !== 'string' || !ids[0] ||
      activation.exactNonceMatched !== true || activation.baselineExcluded !== true ||
      !Number.isFinite(activation.clickedAt) || !Number.isFinite(activation.observedAt) ||
      activation.observedAt < activation.clickedAt
    ) return false;
    if (activation.kind === 'driver-click-persisted-user-v1' && !hasB3PersistenceProof(activation)) return false;
    return createHash('sha256').update(JSON.stringify([sessionId, ids[0]])).digest('hex') === anchor?.key;
  }
  const hits = Array.isArray(events) ? events.filter((e) => e?.attempt === attempt) : [];
  return hits.length === 2 &&
    hits[0].phase === 'composer-submit' && hits[1].phase === 'input-created' &&
    Number.isFinite(hits[0].at) && Number.isFinite(hits[1].at) && hits[1].at >= hits[0].at &&
    /^[a-f0-9]{64}$/.test(hits[1].key) && hits[1].key === anchor?.key;
}
