import type { LiziMcpSessionContext, XdtHelperMcpDeps } from '@cindy/mcps';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { getSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.js';
import { getSessionRuntimeControlSnapshot } from '../../../desktop/src/main/maker-ipc/sessionRuntimeControl.js';
import { getPluginHostToolCaller } from '../../../desktop/src/main/mcp-integrations/hostToolCaller.js';
import { runSubscriptionUsageRequest, type SubscriptionUsageAction, type SubscriptionUsageRemotePorts } from '../../../desktop/src/main/mcp-integrations/subscriptionUsageRemote.js';
import { readSessionQuota } from '../../../desktop/src/main/mcp-integrations/sessionQuota.js';
import { readDeviceProviderCatalog } from '../../../desktop/src/main/remote-agent/controller/deviceCatalog.js';
import { resolveSubscriptionPoolProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { dbToMakerAgentKind, isPluginEngineKind } from '../../../desktop/src/shared/agentKindConversion.js';
import {
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  type SubscriptionProvider,
  type SubscriptionSessionAccountQuery,
} from '../../../desktop/src/shared/subscriptionAccounts.js';
import type { SchedulerScriptSubscriptionUsage } from '../../../desktop/src/main/scheduler-host/script-capability-broker.js';
import type { HostScriptUsageLink } from './hostScriptSubscriptionUsageCore.js';

type WithAccountDataAccess = <T>(
  sessionId: string | undefined,
  operation: (assertCurrent: () => Promise<void>, assertCurrentSync: () => void) => Promise<T>,
) => Promise<T>;

export interface HostSubscriptionUsageToolPorts {
  current(): boolean;
  deviceId?(): string;
  isCallerBlocked?(sessionId: string): boolean;
  withAccountDataAccess: WithAccountDataAccess;
  readLocal(providerId?: string): Promise<{ scope: 'local'; accounts: unknown[] }>;
  readProviderAccountUsage: SubscriptionUsageRemotePorts['local'];
  remoteProviderAccountUsage?: SubscriptionUsageRemotePorts['remote'];
  readSessionAccount?(provider: SubscriptionProvider, query: SubscriptionSessionAccountQuery): Promise<unknown>;
  scriptUsage?(): SchedulerScriptSubscriptionUsage | null;
  link?(): HostScriptUsageLink | null;
}

export function createHostSubscriptionUsageTool(
  ports: HostSubscriptionUsageToolPorts,
): NonNullable<XdtHelperMcpDeps['subscriptionUsage']> {
  const assertOwnerSync = (
    owner: string | null,
    plugin: ReturnType<typeof getPluginHostToolCaller>,
    sessionId?: string,
  ) => {
    plugin?.assertCurrent();
    if (sessionId && ports.isCallerBlocked?.(sessionId)) {
      throw new Error('PERMISSION_DENIED');
    }
    if (!ports.current() || isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner) {
      throw new Error('OWNER_SCOPE_CHANGED');
    }
  };

  const invokeRemoteRead = async (
    deviceId: string,
    channel: string,
    args: unknown[],
    assertSync: () => void,
  ) => {
    const link = ports.link?.();
    if (!link) return { ok: false as const };
    const access = link.captureRemoteAgentAccess(deviceId, true);
    let delivery: ReturnType<HostScriptUsageLink['captureRemoteAgentAccess']> | undefined;
    const sameLink = () => {
      assertSync();
      if (ports.link?.() !== link) throw new Error('OWNER_SCOPE_CHANGED');
    };
    const response = await link.invokeRemoteAgent(deviceId, channel, args, {
      noResultCache: true,
      beforeDispatch: () => {
        sameLink();
        access();
        delivery = link.captureRemoteAgentAccess(deviceId, true);
      },
    });
    sameLink();
    access();
    if (!delivery) return { ok: false as const };
    delivery.assertDeliveryCurrent();
    return response;
  };

  const readUsage = (action: SubscriptionUsageAction, context: LiziMcpSessionContext, providerId?: string, device?: string) =>
    ports.withAccountDataAccess(context.sessionId, async (assertCurrent, assertCurrentSync) => {
      const plugin = !context.sessionId ? getPluginHostToolCaller() : undefined;
      const owner = activeOwnerScopeKey();
      const assertSync = () => {
        assertCurrentSync();
        assertOwnerSync(owner, plugin, context.sessionId);
      };
      const assertCurrentFull = async () => {
        await assertCurrent();
        assertSync();
      };
      assertSync();
      const selfId = ports.deviceId?.();
      const normalizedDevice = device && selfId && device === selfId ? 'local' : device;
      return runSubscriptionUsageRequest(
        { action, providerId, device: normalizedDevice },
        action === 'usage'
          ? { local: ports.readLocal, remote: ports.scriptUsage?.()?.remoteUsage }
          : { local: ports.readProviderAccountUsage, remote: ports.remoteProviderAccountUsage },
        assertCurrentFull,
        assertSync,
      );
    });

  return {
    read: (context, providerId, device) => readUsage('usage', context, providerId, device),
    readProviderAccounts: (context, providerId, device) => readUsage('provider-account-usage', context, providerId, device),
    ...(ports.readSessionAccount ? {
      readSession: (context, sessionId) => ports.withAccountDataAccess(context.sessionId, async assertCurrent => {
        const plugin = !context.sessionId ? getPluginHostToolCaller() : undefined;
        const owner = activeOwnerScopeKey();
        const assertSync = () => assertOwnerSync(owner, plugin, context.sessionId);
        const assertCurrentFull = async () => {
          await assertCurrent();
          assertSync();
        };
        assertSync();
        return readSessionQuota(sessionId, {
          readRoute: async id => {
            const row = await getSessionRowSnapshotStrict(id);
            if (!row || row.status === 'deleted' || isPluginEngineKind(row.agentKind)) return null;
            const kind = dbToMakerAgentKind(row.agentKind);
            const override = getSessionRuntimeControlSnapshot(id).effectiveOverride;
            if (override && (override.agentKind !== kind || (override.agentDeviceId ?? null) !== (row.agentDeviceId ?? null))) {
              return null;
            }
            const providerId = override && override.agentKind === kind
              ? (override.providerId ?? null)
              : (getSessionProvider(id) ?? row.providerId ?? null);
            const modelId = override && override.agentKind === kind
              ? (override.model ?? null)
              : (row.model ?? null);
            const selfId = ports.deviceId?.();
            return {
              providerId,
              modelId,
              deviceId: row.agentDeviceId && row.agentDeviceId !== selfId ? row.agentDeviceId : null,
              remoteHostId: row.remoteHostId ?? null,
              nativeSessionId: row.sdkSessionId ?? null,
            };
          },
          readLocal: query => ports.readSessionAccount!(query.providerId, query),
          readRemote: async (deviceId, query) => {
            const response = await invokeRemoteRead(deviceId, SUBSCRIPTION_ACCOUNTS_CHANNEL, [query], assertSync);
            return response.ok ? response.result : null;
          },
          readShare: async () => null,
          shareAccessEpoch: () => 0,
          resolveSubscription: async (providerId, deviceId) => {
            if (!deviceId) return resolveSubscriptionPoolProvider(providerId)?.kind ?? null;
            const catalog = await readDeviceProviderCatalog(
              (target, channel, args) => invokeRemoteRead(target, channel, args, assertSync),
              deviceId,
            ).catch(() => null);
            const view = !catalog?.stale ? catalog?.views.find(provider => provider.id === providerId) : undefined;
            return view?.subscriptionAccountPool ?? view?.subscriptionPool ?? null;
          },
        }, assertCurrentFull);
      }),
    } : {}),
  };
}
