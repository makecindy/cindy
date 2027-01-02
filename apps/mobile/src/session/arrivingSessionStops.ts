import { isDurableOutboxHandedOff, isDurableOutboxUnsent, type DurableOutboxRecord } from './durableOutbox';
import type { SessionStopRequests, SessionStopTarget } from './sessionStopRequest';

export function createArrivingSessionStops(deps: {
  requests: Pick<SessionStopRequests, 'arriving' | 'takeArrival' | 'forgetArrival' | 'deliver'>;
  records(): readonly DurableOutboxRecord[];
  alreadyPaused(target: SessionStopTarget, clientId: string): boolean;
  stop(target: SessionStopTarget): () => Promise<unknown>;
}) {
  const saved = new Set<string>();
  return () => {
    const arriving = deps.requests.arriving();
    const waiting = new Set(arriving.flatMap(({ clientIds }) => clientIds));
    for (const clientId of saved) if (!waiting.has(clientId)) saved.delete(clientId);
    if (arriving.length === 0) return;
    const records = deps.records();
    for (const { target, clientIds } of arriving) {
      let arrived = false;
      for (const clientId of clientIds) {
        const record = records.find((entry) => entry.deviceId === target.deviceId
          && entry.item.sessionId === target.sessionId && entry.item.clientId === clientId);
        if (record) saved.add(clientId);
        else if (!saved.has(clientId)) continue;
        if (record?.cancelRequested || record?.cleanupOutcome === 'cancelled'
          || (record?.state === 'failed' && isDurableOutboxUnsent(record))) {
          deps.requests.forgetArrival(target, clientId);
          continue;
        }
        if (record && record.state !== 'failed' && !isDurableOutboxHandedOff(record)) continue;
        if (!deps.requests.takeArrival(target, clientId)) continue;
        arrived ||= !deps.alreadyPaused(target, clientId);
      }
      if (arrived) void deps.requests.deliver(target, deps.stop(target));
    }
  };
}
