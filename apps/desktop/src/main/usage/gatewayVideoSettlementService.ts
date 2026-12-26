import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { resolveGatewayConnection } from '../model-access/gatewayConnection.js';
import { createLogger } from '../logger.js';
import { enqueueDurableWrite } from '../messagePersistBroadcaster.desktop.js';
import { broadcastTurnCostPayload } from '../turnCostBroadcaster.js';
import { broadcastSessionSpend } from '../sessionSpendBroadcaster.js';
import { rebroadcastTodaySpend } from '../usageBroadcaster.js';
import { broadcastSchedulerChanged } from '../maker-ipc/schedule.js';
import { refreshMediaUserTurnCost } from './mediaTurnCost.js';
import { fetchGatewayVideoSettlement } from './gatewayVideoSettlementPoll.js';
import { createGatewayVideoSettlementService, type VideoSettlementGeneration } from './gatewayVideoSettlementServiceCore.js';

function current(snapshot: CurrentDbClientSnapshot, generation: VideoSettlementGeneration) {
  const session = getActiveAppSession();
  const db = getCurrentDbClientSnapshot();
  return session.mode === 'cloud' && session.dataOwnerId === snapshot.userId && session.generation === generation &&
    !isAppSessionBoundaryPending() && db?.client === snapshot.client && db.clientEpoch === snapshot.clientEpoch;
}

const service = createGatewayVideoSettlementService({
  snapshot: () => getCurrentDbClientSnapshot(),
  generation: () => getActiveAppSession().generation,
  isCurrent: current,
  gatewayConnection: () => resolveGatewayConnection('xd'),
  fetchSettlement: input => fetchGatewayVideoSettlement(input),
  enqueueDurableWrite: (label, write) => enqueueDurableWrite(label, write),
  refreshMediaUserTurnCost: (db, sessionId, clientId) => refreshMediaUserTurnCost(db, sessionId, clientId),
  broadcastTurnCostPayload: (payload, scope) => broadcastTurnCostPayload(payload, scope),
  broadcastSchedulerChanged: scheduleId => broadcastSchedulerChanged(scheduleId),
  broadcastSessionSpend: (payload, scope) => broadcastSessionSpend(payload, scope),
  rebroadcastTodaySpend: scope => rebroadcastTodaySpend(scope),
  log: createLogger('gatewayVideoSettlement'),
});

export const gatewayVideoSettlementObserver = service.observer;

export function stopVideoSettlementRecovery() {
  service.stop();
}

export function startVideoSettlementRecovery() {
  service.start();
}

export function reopenVideoSettlementForSession(sessionId: string) {
  return service.reopenForSession(sessionId);
}
