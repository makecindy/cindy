import { runtimeCustomProviderId, storedCustomProviderId, type AgentKind, type CustomProviderConfig } from '@cindy/model-providers';

import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  parseCustomProviderUpdateOptions,
  parseRuntimeKeys,
  type ProviderMutationCore,
  type ProviderListing,
} from '../../../desktop/src/main/maker-ipc/providerMutationCore.js';
import { validateCustomProviderConfig } from '../../../desktop/src/main/maker-host/custom-provider-store.js';
import { subscriptionAccountKind } from '../../../desktop/src/main/maker-host/subscription-account-kind.js';
import { getProviderRouteCredentialRevision } from '../../../desktop/src/main/maker-host/provider-route.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import {
  isProviderConnectionChanged, isProviderCredentialsNotWritten, PROVIDER_CONNECTION_CHANGED, PROVIDER_CREDENTIALS_NOT_WRITTEN,
} from '../../../desktop/src/shared/customProviderUpdate.js';
import { createIpcError, isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { isManagedSidecarProviderId } from '../../../desktop/src/shared/localModelRuntime.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  createHostProviderAdmin,
  type HostProviderAdminDeps,
  type ProviderWriteAdmission,
} from '../agent/provider-admin.js';
import type { HostIpcBinding, HostIpcHandlerContext } from './index.js';

export interface ProviderCustomDeps {
  admin?: ReturnType<typeof createHostProviderAdmin>;
  providerCustom: Omit<HostProviderAdminDeps, 'enqueueDisableWrite'
    | 'withAvailabilityPolicyMutation' | 'stageClearRemoteProviderAccess' | 'broadcastProviderChanged' | 'broadcastReferenceModelPricingChanged'> & {
    getConfig(): ProviderWriteAdmission['config'] | null;
    onProfileWritable?(listener: () => Promise<void> | void): void;
  };
  withAvailabilityPolicyMutation: HostProviderAdminDeps['withAvailabilityPolicyMutation'];
  stageClearRemoteProviderAccess: HostProviderAdminDeps['stageClearRemoteProviderAccess'];
  broadcastProviderChanged(): void;
  broadcastReferenceModelPricingChanged(): void;
  isOwnerCurrent(owner: HostIpcOwnerStamp): boolean;
  isOwnerBoundaryPending(): boolean;
  assertWritable(): void;
  profileHoldGeneration(): number;
}

export interface ProviderSettingsQueues {
  enqueueDisableWrite<T>(run: () => T | Promise<T>): Promise<T>;
}

export function createProviderSettingsQueues(): ProviderSettingsQueues {
  let tail: Promise<unknown> = Promise.resolve();
  return {
    enqueueDisableWrite: <T>(run: () => T | Promise<T>): Promise<T> => {
      const result = tail.catch(() => undefined).then(run);
      tail = result.then(() => undefined, () => undefined);
      return result;
    },
  };
}

const nullAsAbsent = (value: unknown) => (value === null ? undefined : value);

export function providerAdminFor(deps: Omit<ProviderCustomDeps, 'assertWritable'>, queues: ProviderSettingsQueues) {
  return createHostProviderAdmin({
    ...deps.providerCustom,
    enqueueDisableWrite: run => queues.enqueueDisableWrite(run),
    withAvailabilityPolicyMutation: (providerId, run) => deps.withAvailabilityPolicyMutation(providerId, run),
    stageClearRemoteProviderAccess: providerId => deps.stageClearRemoteProviderAccess(providerId),
    broadcastProviderChanged: () => deps.broadcastProviderChanged(),
    broadcastReferenceModelPricingChanged: () => deps.broadcastReferenceModelPricingChanged(),
  });
}

export function providerCustomIpcBindings(
  deps: ProviderCustomDeps,
  queues: ProviderSettingsQueues,
  consumeListing: (caller: HostIpcHandlerContext, receipt: string, id: string, agent: AgentKind) =>
    { listing: ProviderListing; restore(): void },
): Record<string, HostIpcBinding> {
  const { providerCustom } = deps;
  const admin = deps.admin ?? providerAdminFor(deps, queues);
  const admissionRefusals = new WeakSet<object>();

  const admissionFor = (owner: HostIpcOwnerStamp): ProviderWriteAdmission => {
    const config = providerCustom.getConfig();
    if (!config) throwIpcError('PRECONDITION_FAILED', 'Host runtime is not ready');
    const database = getCurrentDbClientSnapshot();
    const holdGeneration = deps.profileHoldGeneration();
    const check = () => {
      if (deps.isOwnerBoundaryPending() || !deps.isOwnerCurrent(owner) || getCurrentDbClientSnapshot() !== database) {
        throwIpcError('OWNER_CHANGED', 'Active account changed');
      }
      if (deps.profileHoldGeneration() !== holdGeneration) {
        throwIpcError('PRECONDITION_FAILED', 'Profile was handed over while this request waited');
      }
      deps.assertWritable();
    };
    return {
      config,
      admitWrite: () => {
        try { check(); } catch (error) {
          if (error && typeof error === 'object') admissionRefusals.add(error);
          throw error;
        }
      },
    };
  };

  providerCustom?.onProfileWritable?.(() => {
    let admission: ProviderWriteAdmission;
    try {
      admission = admissionFor(getActiveDataOwnerPushStamp());
      admission.admitWrite();
    } catch { return; }
    return admin.sweep(admission);
  });

  const assertServedOnHost = (providerId: string, native?: string) => {
    if (isManagedSidecarProviderId(providerId) || native === 'claude' || native === 'xai'
      || subscriptionAccountKind(providerId) !== null) {
      throwIpcError('UNSUPPORTED_CAPABILITY', 'This connection is not changed on the Host');
    }
  };
  const assertOwnerScope = (input: unknown, ctx: HostIpcHandlerContext) => {
    const scope = nullAsAbsent(input) as { dataOwnerId?: unknown; ownerGeneration?: unknown } | undefined;
    if (scope && (scope.dataOwnerId !== ctx.owner.dataOwnerId || scope.ownerGeneration !== ctx.owner.ownerGeneration)) {
      throwIpcError('OWNER_CHANGED', 'Active account changed');
    }
  };
  const parse = <T>(value: T | null, message: string): T => {
    if (value === null) throwIpcError('INVALID_PARAMS', message);
    return value;
  };

  const handler = (
    action: (args: readonly unknown[], ctx: HostIpcHandlerContext) => (core: ProviderMutationCore) => Promise<unknown>,
  ): HostIpcBinding => async (args, ctx) => {
    try {
      const admission = admissionFor(ctx.owner);
      admission.admitWrite();
      const work = action(args, ctx);
      return await admin.run(admission, work);
    } catch (error) {
      if (error && typeof error === 'object' && admissionRefusals.has(error)) throw error;
      if (isProviderCredentialsNotWritten(error)) {
        throw createIpcError('PRECONDITION_FAILED', PROVIDER_CREDENTIALS_NOT_WRITTEN);
      }
      if (isProviderConnectionChanged(error)) throw createIpcError('PRECONDITION_FAILED', PROVIDER_CONNECTION_CHANGED);
      if (isIpcError(error)) throw createIpcError(error.code, 'Provider change was not applied');
      throw new Error('Provider change failed');
    }
  };

  const createOrUpdate = (creating: boolean) => handler(([input, keyInput, optionsInput], ctx) => {
    const validation = validateCustomProviderConfig(input, creating ? undefined : { allowLegacyXai: true });
    if (!validation.ok) throwIpcError(validation.code, 'Invalid custom provider');
    const config = input as CustomProviderConfig;
    const keys = parse(parseRuntimeKeys(nullAsAbsent(keyInput)), 'invalid provider runtime keys');
    const options = parse(parseCustomProviderUpdateOptions(nullAsAbsent(optionsInput), creating), 'invalid custom provider options');
    assertServedOnHost(config.id, config.auth?.native);
    return async core => {
      if (creating) return core.createCustomProvider(config, keys, options);
      if (!options.listingReceipts) return core.updateCustomProvider(config, keys, options);
      const id = storedCustomProviderId(config.id);
      const restore: Array<() => void> = [];
      for (const agent of Object.keys(options.listingReceipts) as AgentKind[]) {
        const receipt = options.listingReceipts[agent]!;
        const ticket = consumeListing(ctx, receipt, runtimeCustomProviderId(id), agent);
        restore.push(ticket.restore);
        options.listingReceipts[agent] = core.issueListingReceipt(
          id, agent, getProviderRouteCredentialRevision(id), core.modelSourceConfigGenerations.get(id), ticket.listing,
        );
      }
      const result = await core.updateCustomProvider(config, keys, options);
      if (!result.ok) for (const restoreReceipt of restore) restoreReceipt();
      return result;
    };
  });

  return {
    'maker:provider:custom:create': createOrUpdate(true),
    'maker:provider:custom:delete': handler(([providerId, ownerScope, optionsInput], ctx) => {
      assertOwnerScope(ownerScope, ctx);
      const options = parse(parseCustomProviderUpdateOptions(nullAsAbsent(optionsInput)), 'Invalid provider change options');
      const id = providerId as string;
      assertServedOnHost(id);
      if ([id, runtimeCustomProviderId(id)].some(groupId => providerCustom.hasProviderGroup(groupId))) {
        throwIpcError('UNSUPPORTED_CAPABILITY', 'Provider groups are not changed on the Host');
      }
      return core => core.deleteCustomProvider(id, options);
    }),
    'maker:provider:custom:disconnect': handler(([providerId, ownerScope, optionsInput], ctx) => {
      assertOwnerScope(ownerScope, ctx);
      const options = parse(parseCustomProviderUpdateOptions(nullAsAbsent(optionsInput)), 'Invalid provider change options');
      const id = storedCustomProviderId(providerId as string);
      assertServedOnHost(id);
      return core => core.disconnectCustomProvider(id, options);
    }),
    'maker:provider:custom:update': createOrUpdate(false),
  };
}
