import { and, eq, isNull } from 'drizzle-orm';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { agentDeviceRouteFields } from '../../../desktop/src/main/localDb/agentSwitchRows.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import type { ExecutionStorage } from '../agent/wave4/providerGroup/executionCore.js';
import {
  createProviderGroupDeviceDispatch, type GroupDeviceAccess, type GroupDeviceLink, type GroupRouteRow,
} from '../agent/wave4/providerGroup/deviceDispatchCore.js';

export interface HostProviderGroupDeviceDispatchDeps {
  link(): GroupDeviceLink | null;
  shareAccess?(shareId: string): GroupDeviceAccess | null;
  held(): boolean;
  holdGeneration(): number;
  storage: ExecutionStorage;
  routeChanged?(sessionId: string, route: GroupRouteRow): void;
}

const matches = (column: typeof sessions.providerId | typeof sessions.agentDeviceId, value: string | null) =>
  value === null ? isNull(column) : eq(column, value);

export function createHostProviderGroupDeviceDispatch(deps: HostProviderGroupDeviceDispatchDeps) {
  return createProviderGroupDeviceDispatch({
    owner: activeOwnerScopeKey,
    held: deps.held,
    holdGeneration: deps.holdGeneration,
    link: deps.link,
    ...(deps.shareAccess ? { shareAccess: deps.shareAccess } : {}),
    readGroup: providerId => deps.storage.groups.readProviderGroup(providerId),
    readBinding: sessionId => deps.storage.bindings.readProviderGroupBinding(sessionId),
    async writeRoute(sessionId, next, expected, beforeWrite) {
      const db = getCurrentDbClientSnapshot();
      if (!db) return false;
      beforeWrite();
      const result = db.client.drizzle.update(sessions)
        .set({ ...agentDeviceRouteFields(next.agentDeviceId), providerId: next.providerId, updatedAt: Date.now() })
        .where(and(eq(sessions.id, sessionId), isNull(sessions.remoteHostId), matches(sessions.providerId, expected.providerId),
          matches(sessions.agentDeviceId, expected.agentDeviceId)))
        .run();
      if (result.changes !== 1) return false;
      deps.routeChanged?.(sessionId, next);
      return true;
    },
  });
}
