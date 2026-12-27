import { findCatalogModel, type ProviderView } from '@cindy/model-providers';
import type { Session } from '@cindy/maker-core';
import { getXdGatewayModelAccessSnapshot } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { createMakerLogger } from '../../../desktop/src/main/maker-host/logger-adapter.js';
import { describeModelRouteRejection } from '../../../desktop/src/main/maker-host/model-route-guard.js';
import { verdictForModelRouteWithProviders } from '../../../desktop/src/main/maker-host/model-route-guard-catalog.js';
import { getSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { resolveSubscriptionPoolProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { peekSessionSubscriptionPoolAccountId } from '../../../desktop/src/main/subscription-accounts/session.js';
import { readAccountBinding, writeAccountBindings } from '../../../desktop/src/main/subscription-accounts/store.js';
import { readTaskPoolAccount, type TaskAccountSession } from '../../../desktop/src/main/subscription-accounts/taskAccount.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type TurnSession = Pick<Session, 'id' | 'agentKind' | 'model' | 'agentDeviceId' | 'remoteHostId' | 'sdkSessionId'>;

export interface TurnProviderPorts {
  listProviderViews(): Promise<ProviderView[]>;
  isGroupTask(sessionId: string, providerId: string, nativeId: string | null): boolean;
}

const log = createMakerLogger('turn-provider');

function readOtherAccount(sessionId: string, task: TaskAccountSession) {
  const bound = readTaskPoolAccount(sessionId, task);
  return bound && bound.accountId !== resolveSubscriptionPoolProvider(task.providerId)?.ownAccount ? bound : null;
}

export async function inheritTaskAccount(
  source: TaskAccountSession & { id: string }, forkPoint: Pick<TaskAccountSession, 'providerId' | 'agentKind' | 'sdkSessionId'>,
  childId: string, assertCurrent?: () => void,
): Promise<void> {
  const { providerId, agentKind, sdkSessionId } = forkPoint;
  const kind = resolveSubscriptionPoolProvider(providerId)?.kind;
  const ownRecord = kind && sdkSessionId && sdkSessionId !== source.sdkSessionId && readAccountBinding(`native:${sdkSessionId}`, kind);
  const bound = readOtherAccount(ownRecord ? childId : source.id, { ...source, providerId, agentKind, sdkSessionId });
  if (bound) await writeAccountBindings([`task:${childId}`], bound.provider, bound.accountId, providerId!, assertCurrent);
}

export function createTurnProviderCheck(ports: TurnProviderPorts) {
  return async (session: TurnSession): Promise<void> => {
    const { agentKind, id } = session;
    if ((agentKind !== 'codex' && agentKind !== 'claude-code') || session.agentDeviceId || session.remoteHostId) return;
    const providerId = getSessionProvider(id);
    const nativeId = session.sdkSessionId || null;
    if (!providerId || ports.isGroupTask(id, providerId, nativeId)) return;
    const model = session.model ?? '';
    const unavailable = (): never => throwIpcError('MODEL_SELECTION_UNAVAILABLE',
      describeModelRouteRejection('explicit-source-unavailable', model, providerId));

    let views: ProviderView[];
    try {
      views = await ports.listProviderViews();
    } catch (error) {
      log.warn('the provider of a task could not be read before its turn', { sessionId: id, error });
      throwIpcError('MODEL_CATALOG_UNCONFIRMED',
        'The provider of this task could not be read. The saved model selection has been kept. Try again.');
    }
    const provider = views.find(view => view.id === providerId);
    if (!provider?.connected) return unavailable();

    const bound = readOtherAccount(id, { status: 'active', providerId, agentKind, sdkSessionId: nativeId });
    if (bound && bound.accountId !== peekSessionSubscriptionPoolAccountId(id)) unavailable();

    if (!model || (providerId === 'xd' && !getXdGatewayModelAccessSnapshot().authoritative)) return;
    if (provider.source !== 'builtin' && !findCatalogModel(provider, model, agentKind)) unavailable();
    const verdict = await verdictForModelRouteWithProviders(async () => views, agentKind, model, providerId);
    if (verdict.kind === 'reroute' && (verdict.reason === 'stale-explicit-provider' || verdict.reason === 'payment-required')) unavailable();
    if (verdict.kind !== 'reject') return;
    if (verdict.reason === 'explicit-source-unavailable') unavailable();
    if (verdict.reason === 'payment-required' || verdict.reason === 'upstream-application-required')
      throwIpcError('PERMISSION_DENIED', describeModelRouteRejection(verdict.reason, model, providerId));
  };
}
