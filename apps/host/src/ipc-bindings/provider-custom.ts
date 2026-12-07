/**
 * Host IPC bindings for the `provider-custom` registry family:
 * - `maker:provider:custom:create`
 * - `maker:provider:custom:delete`
 * - `maker:provider:custom:disconnect`
 * - `maker:provider:custom:update`
 *
 * Input is parsed the way the desktop handlers parse it (providerHandlers.ts) and the
 * transactions are the shared mutation core, wired to the Host in agent/provider-admin.ts.
 *
 * Each call captures its admission at entry: the ingress owner, the owner's database and the
 * profile hold generation. The admission is checked at entry, again in the same synchronous step
 * as every write (persisting and rolling back alike), so a hold, a whole hold cycle or an account
 * switch (A→B→A included) that lands while the call waits stops the next write. A late write can
 * only reach the provider config and database the call captured. Errors keep their code and lose
 * their message, so no key, header or connection detail leaves in an error body.
 *
 * A hold that stops a call after it wrote is answered as PRECONDITION_FAILED
 * `credentials-not-written` (agent/provider-admin.ts); nothing of the call is written later.
 * Whenever the profile becomes writable again (the desktop released it, or the owner runtime
 * started unheld) a bounded sweep clears credentials left without a connection.
 */

import { runtimeCustomProviderId, storedCustomProviderId, type CustomProviderConfig } from '@cindy/model-providers';

import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import {
  parseCustomProviderUpdateOptions,
  parseRuntimeKeys,
  type ProviderMutationCore,
} from '../../../desktop/src/main/maker-ipc/providerMutationCore.js';
import { validateCustomProviderConfig } from '../../../desktop/src/main/maker-host/custom-provider-store.js';
import { subscriptionAccountKind } from '../../../desktop/src/main/maker-host/subscription-account-kind.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { isProviderCredentialsNotWritten, PROVIDER_CREDENTIALS_NOT_WRITTEN } from '../../../desktop/src/shared/customProviderUpdate.js';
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
  providerCustom: Omit<HostProviderAdminDeps, 'enqueueDisableWrite' | 'listProviderViews'
    | 'withAvailabilityPolicyMutation' | 'broadcastProviderChanged' | 'broadcastReferenceModelPricingChanged'> & {
    /** The current owner's provider config; null until the owner runtime is ready. */
    getConfig(): ProviderWriteAdmission['config'] | null;
    /** Subscribes to the profile becoming writable (released by the desktop, or the owner runtime started). */
    onProfileWritable?(listener: () => Promise<void> | void): void;
  };
  listProviderViews: HostProviderAdminDeps['listProviderViews'];
  withAvailabilityPolicyMutation: HostProviderAdminDeps['withAvailabilityPolicyMutation'];
  broadcastProviderChanged(): void;
  broadcastReferenceModelPricingChanged(): void;
  isOwnerCurrent(owner: HostIpcOwnerStamp): boolean;
  isOwnerBoundaryPending(): boolean;
  assertWritable(): void;
  profileHoldGeneration(): number;
}

/** Queues shared with the model settings family. */
export interface ProviderSettingsQueues {
  enqueueDisableWrite<T>(run: () => T | Promise<T>): Promise<T>;
}

/** The settings queues; the disable queue is the model settings family's write queue. */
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

export function providerCustomIpcBindings(
  deps: ProviderCustomDeps,
  queues: ProviderSettingsQueues,
): Record<string, HostIpcBinding> {
  const { providerCustom } = deps;
  const admin = createHostProviderAdmin({
    ...providerCustom,
    listProviderViews: () => deps.listProviderViews(),
    enqueueDisableWrite: run => queues.enqueueDisableWrite(run),
    withAvailabilityPolicyMutation: (providerId, run) => deps.withAvailabilityPolicyMutation(providerId, run),
    broadcastProviderChanged: () => deps.broadcastProviderChanged(),
    broadcastReferenceModelPricingChanged: () => deps.broadcastReferenceModelPricingChanged(),
  });
  /** Refusals raised by an admission check; they keep their message (a hold reason, never user data). */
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

  // Bindings built for other families may omit this family's runtime; it is read lazily elsewhere.
  providerCustom?.onProfileWritable?.(() => {
    let admission: ProviderWriteAdmission;
    try {
      admission = admissionFor(getActiveDataOwnerPushStamp());
      admission.admitWrite();
    } catch { return; }
    return admin.sweep(admission);
  });

  /**
   * Connections the Host does not change yet (see agent/provider-admin.ts). They answer
   * UNSUPPORTED_CAPABILITY, as these channels did in client mode before the Host served them:
   * a desktop connected to a Host has no local path for them.
   */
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
      // A call a hold stopped after it wrote: the window says the connection may lack its key.
      if (isProviderCredentialsNotWritten(error)) {
        throw createIpcError('PRECONDITION_FAILED', PROVIDER_CREDENTIALS_NOT_WRITTEN);
      }
      if (isIpcError(error)) throw createIpcError(error.code, 'Provider change was not applied');
      throw new Error('Provider change failed');
    }
  };

  const createOrUpdate = (creating: boolean) => handler(([input, keyInput, optionsInput]) => {
    const validation = validateCustomProviderConfig(input, creating ? undefined : { allowLegacyXai: true });
    if (!validation.ok) throwIpcError(validation.code, 'Invalid custom provider');
    const config = input as CustomProviderConfig;
    const keys = parse(parseRuntimeKeys(nullAsAbsent(keyInput)), 'invalid provider runtime keys');
    const options = parse(parseCustomProviderUpdateOptions(nullAsAbsent(optionsInput), creating), 'invalid custom provider options');
    assertServedOnHost(config.id, config.auth?.native);
    return core => (creating ? core.createCustomProvider(config, keys, options) : core.updateCustomProvider(config, keys, options));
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
