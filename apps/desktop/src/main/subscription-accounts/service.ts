import { runDesktopProviderWork } from '../provider-group/writeBarrierCore.js';
import { withDesktopSubscriptionWriter } from './quotaWriterCore.js';
import { isProviderDisabled } from '@cindy/model-providers';
import { isPluginEngineProviderIdShape, type SubscriptionAccountCommand, type SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { withAvailabilityPolicyLock } from '../device-link/providerShareAvailabilityPolicy.js';
import { isRemoteProviderInvocationAllowed, setRemoteProviderInvocationEnabled } from '../maker-host/remote-provider-access-store.js';
import { runPluginEngineAccountCommand } from '../plugin-engine-accounts/runtime.js';
import { readSubscriptionPool, runSubscriptionAccountCommand } from './runtime.js';
import {
  getMaker,
  getMakerIfReady,
  refreshSelectableModelsAndBroadcast,
} from '../maker-host/index.js';
import { requestAnthropicModelProbe } from '../maker-host/model-discovery/anthropic.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { getSessionProvider } from '../maker-host/session-provider-store.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import {
  isNativeProviderAuthBound,
  isNativeProviderAuthSharedSystemCredential,
} from '../maker-host/nativeProviderAuthBinding.js';
import { publishSubscriptionPoolProviders } from '../maker-host/createDesktopProviderService.js';
import { migrateLegacyCodexAccounts, readAccountBinding, readLegacyCodexAccountId } from './store.js';
import { placeSubscriptionAccount, resolveSubscriptionPoolProvider } from './placement.js';

async function registerLegacyCodexConnection(providerId: string | null, assertCurrent: () => void): Promise<void> {
  assertCurrent();
  if (!providerId || resolveSubscriptionPoolProvider(providerId)) return;
  const connection = getActiveCatalog().providers.find((provider) =>
    provider.id === providerId && provider.source === 'user' && provider.auth.native === 'codex');
  if (!connection) return;
  const nativeDefault = isNativeProviderAuthBound('openai');
  await migrateLegacyCodexAccounts(
    [{ providerId, paused: isProviderDisabled(readModelDisableOverrides(), providerId) }],
    { preserveDefault: nativeDefault, legacyDefault: nativeDefault && !isNativeProviderAuthSharedSystemCredential('openai') },
  );
  assertCurrent();
  const accountId = readLegacyCodexAccountId(providerId);
  if (!accountId) throw new Error('Too many subscription accounts');
  await placeSubscriptionAccount('openai', accountId, providerId);
  assertCurrent();
}

function requestAccountModels(kind: SubscriptionProvider | undefined) {
  if (kind === 'anthropic') requestAnthropicModelProbe();
  else void getMaker().refreshAgentLocalModels('codex', { credentialMode: 'oauth-bearer' }).catch(() => {});
}

export function refreshLinkedSubscriptionProvider(kind: SubscriptionProvider) {
  requestAccountModels(kind);
  publishSubscriptionPoolProviders();
  refreshSelectableModelsAndBroadcast({ providerId: kind });
}

export async function executeSubscriptionAccountCommand(
  command: SubscriptionAccountCommand,
  assertCanMerge?: () => void,
  options?: { staleWhileRevalidate?: boolean },
) {
  const execute = () => executeAccountCommand(command, assertCanMerge, options);
  if (isPluginEngineProviderIdShape(command.providerId)) return runDesktopProviderWork(execute);
  if (command.action === 'read' || command.action === 'preview') return runDesktopProviderWork(execute);
  return withDesktopSubscriptionWriter(execute);
}

async function executeAccountCommand(
  command: SubscriptionAccountCommand,
  assertCanMerge?: () => void,
  options?: { staleWhileRevalidate?: boolean },
) {
  const owner = activeOwnerScopeKey();
  const assertCurrent = () => {
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('Subscription accounts changed');
  };
  const staleWhileRevalidate = command.action === 'read'
    && command.forceRefresh !== true
    && (options?.staleWhileRevalidate ?? Boolean(getDeviceLinkInvokeContext()));
  if (isPluginEngineProviderIdShape(command.providerId)) {
    return runPluginEngineAccountCommand(command, {
      onSeparateProviderRetired: async (providerId, assertStillOwner) => {
        assertCurrent();
        assertStillOwner();
        await setRemoteProviderInvocationEnabled(providerId, false, { onlyIfAllowed: true });
      },
      isTargetRemotelyAccessible: (providerId) => isRemoteProviderInvocationAllowed(providerId, { fresh: true }),
      withProviderAccessLock: (_providerId, work) => withAvailabilityPolicyLock(work),
      ...(staleWhileRevalidate ? { staleWhileRevalidate: true } : {}),
    });
  }
  if (command.action === 'merge' || command.action === 'place' || command.action === 'add') {
    await registerLegacyCodexConnection(command.action === 'place' ? null : command.providerId, assertCurrent);
    if (command.action !== 'add') await registerLegacyCodexConnection(command.target, assertCurrent);
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending())
      throw new Error('Subscription accounts changed');
  }
  let result = await runSubscriptionAccountCommand(
    command,
    assertCanMerge,
    undefined,
    staleWhileRevalidate ? { staleWhileRevalidate: true } : undefined,
  );
  const kind = result.kind ?? resolveSubscriptionPoolProvider(command.providerId)?.kind;
  if (
    command.action === 'read' &&
    command.taskId &&
    result.configured &&
    result.boundAccountId === null &&
    kind
  ) {
    const maker = getMakerIfReady();
    const meta = await maker?.getSessionMeta(command.taskId);
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending())
      throw new Error('Subscription accounts changed');
    const providerId = getSessionProvider(command.taskId);
    if (
      !maker ||
      (meta?.sdkSessionId &&
        !meta.remoteHostId &&
        !meta.agentDeviceId &&
        (!providerId || providerId === command.providerId) &&
        (kind === 'openai' || meta.agentKind === 'claude-code'))
    ) {
      result.boundAccountId = meta?.sdkSessionId
        ? readAccountBinding(`native:${meta.sdkSessionId}`, kind)?.accountId
        : undefined;
      if (result.boundAccountId && !result.accounts.some(account => account.id === result.boundAccountId)) {
        result = await readSubscriptionPool(command.providerId, false, command.taskId, meta?.sdkSessionId);
        assertCurrent();
      }
    }
  }
  if (command.action === 'add' || command.action === 'connect' || command.action === 'login' || command.action === 'create') {
    requestAccountModels(kind);
  }
  if (command.action !== 'read' && command.action !== 'preview' && command.action !== 'cancel') {
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending())
      throw new Error('Subscription accounts changed');
    publishSubscriptionPoolProviders();
    refreshSelectableModelsAndBroadcast({ providerId: command.providerId });
  }
  return result;
}
