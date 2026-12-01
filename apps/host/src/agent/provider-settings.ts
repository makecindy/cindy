/**
 * Provider display order, presentation, and model/provider disable mutations for cindy-host.
 *
 * Uses the exact same owner-scoped persistence stores and validation invariants as Desktop's
 * `providerHandlers.ts`, so Web and Electron client-mode edits write directly into the shared
 * Desktop profile and broadcast `maker:provider:changed`.
 */

import {
  remoteProviderDisableKey,
  storedCustomProviderId,
  type CustomProviderConfig,
  type ProviderView,
} from '@cindy/model-providers';
import {
  isProviderConnectionIcon,
  isProviderConnectionImage,
  type ConnectionArtwork,
} from '@cindy/model-providers/branding';
import {
  MAX_PROVIDER_ORDER_ID_LENGTH,
  MAX_PROVIDER_ORDER_ITEMS,
} from '../../../desktop/src/shared/providerOrder.js';
import { isProviderShareAgentDeviceId } from '../../../desktop/src/shared/providerShare.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

const MAX_DISABLE_ID_LENGTH = 256;
const MAX_DISABLE_MODEL_IDS = 512;

export interface HostProviderOwnerSession {
  readonly dataOwnerId: string | null;
  readonly generation: number;
  readonly pending?: boolean;
}

export interface HostProviderSettingsDeps {
  currentOwnerSession(): HostProviderOwnerSession;
  listProviders(): Promise<readonly ProviderView[]>;
  listProviderIds(): readonly string[];
  setProviderOrder(providerIds: readonly string[]): boolean;
  setProviderPresentation(providerId: string, patch: { name?: string; removed?: boolean }): Promise<void>;
  readProviderConnectionIcons(): Readonly<Record<string, ConnectionArtwork>>;
  setProviderConnectionIcon(providerId: string, icon: ConnectionArtwork | null): Promise<void>;
  getCustomProvider(id: string): Promise<CustomProviderConfig | null>;
  updateCustomProvider(id: string, config: CustomProviderConfig): Promise<CustomProviderConfig | null>;
  refreshCustomProviders(): Promise<unknown>;
  setModelsDisabled(providerId: string, modelIds: readonly string[], disabled: boolean): void;
  setProviderDisabled(providerId: string, disabled: boolean): void;
  setProviderHidden(providerId: string, hidden: boolean): void;
  clearProviderDisableOverrides(providerId: string): void;
  broadcastChanged(): void;
  logWarn?(message: string, details?: Record<string, unknown>): void;
}

export function createHostProviderSettings(deps: HostProviderSettingsDeps) {
  let modelDisableMutationTail: Promise<unknown> = Promise.resolve();
  const customProviderMutationTails = new Map<string, Promise<unknown>>();

  const enqueueDisableWrite = <T>(run: () => T | Promise<T>): Promise<T> => {
    const previous = modelDisableMutationTail;
    const result = previous.catch(() => undefined).then(run);
    modelDisableMutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const withCustomProviderMutation = <T>(id: string, run: () => Promise<T>): Promise<T> => {
    const previous = customProviderMutationTails.get(id) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(run);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    customProviderMutationTails.set(id, tail);
    void tail.finally(() => {
      if (customProviderMutationTails.get(id) === tail) {
        customProviderMutationTails.delete(id);
      }
    });
    return result;
  };

  const assertRequestedOwner = (
    requestedDataOwnerId: string | null,
    requestedOwnerGeneration: number,
    message = 'active account changed during provider mutation',
  ): void => {
    const current = deps.currentOwnerSession();
    if (
      current.pending ||
      current.dataOwnerId !== requestedDataOwnerId ||
      current.generation !== requestedOwnerGeneration
    ) {
      throwIpcError('INTERNAL', message);
    }
  };

  const setProviderOrder = (input: unknown): { ok: true } => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throwIpcError('INVALID_PARAMS', 'invalid provider order input');
    }
    const value = input as Record<string, unknown>;
    const keys = Object.keys(value);
    const requestedDataOwnerId = value.dataOwnerId;
    const requestedOwnerGeneration = value.ownerGeneration;
    const ids = value.providerIds;
    if (
      keys.length !== 3 ||
      (requestedDataOwnerId !== null && typeof requestedDataOwnerId !== 'string') ||
      typeof requestedOwnerGeneration !== 'number' ||
      !Number.isSafeInteger(requestedOwnerGeneration) ||
      requestedOwnerGeneration < 0 ||
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > MAX_PROVIDER_ORDER_ITEMS ||
      ids.some(
        (id) =>
          typeof id !== 'string' || id.length === 0 || id.length > MAX_PROVIDER_ORDER_ID_LENGTH,
      ) ||
      new Set(ids).size !== ids.length
    ) {
      throwIpcError('INVALID_PARAMS', 'providerIds must be a bounded unique non-empty string[]');
    }
    assertRequestedOwner(requestedDataOwnerId as string | null, requestedOwnerGeneration);
    const catalogIds = new Set(deps.listProviderIds());
    const requestedIds = ids as string[];
    if (requestedIds.some((id) => !catalogIds.has(id))) {
      throwIpcError('INVALID_PARAMS', 'providerIds must belong to the current provider catalog');
    }
    try {
      const changed = deps.setProviderOrder(requestedIds);
      if (changed) deps.broadcastChanged();
    } catch (err) {
      deps.logWarn?.('provider display order persist failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      throwIpcError('INTERNAL', 'failed to persist provider order');
    }
    return { ok: true };
  };

  const setProviderPresentation = async (input: unknown): Promise<void> => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throwIpcError('INVALID_PARAMS', 'Invalid presentation');
    }
    const value = input as Record<string, unknown>;
    if (
      typeof value.ownerGeneration !== 'number' ||
      !Number.isSafeInteger(value.ownerGeneration) ||
      (value.dataOwnerId !== null && typeof value.dataOwnerId !== 'string')
    ) {
      throwIpcError('INVALID_PARAMS', 'Owner required');
    }
    const providerId = value.providerId ?? 'openai';
    if (typeof providerId !== 'string') {
      throwIpcError('INVALID_PARAMS', 'Invalid provider');
    }
    const requestedOwnerId = value.dataOwnerId as string | null;
    const requestedOwnerGeneration = value.ownerGeneration;
    assertRequestedOwner(requestedOwnerId, requestedOwnerGeneration);
    const provider = (await deps.listProviders()).find((p) => p.id === providerId);
    assertRequestedOwner(requestedOwnerId, requestedOwnerGeneration);
    if (!provider || provider.id === 'xd') {
      throwIpcError('INVALID_PARAMS', 'Provider does not support presentation overrides');
    }
    if (provider.source === 'organization') {
      throwIpcError('PERMISSION_DENIED', 'Enterprise connections are managed by your organization');
    }
    if (value.action === 'rename' || value.action === 'appearance') {
      const name = typeof value.name === 'string' ? value.name.trim() : undefined;
      const icon = value.icon;
      if ((value.name !== undefined || value.action === 'rename') && (!name || name.length > 128)) {
        throwIpcError('INVALID_PARAMS', 'Invalid provider name');
      }
      if (
        (value.action === 'appearance' && provider.source !== 'user') ||
        (icon !== undefined &&
          (value.action !== 'appearance' ||
            (icon !== null && !isProviderConnectionIcon(icon) && !isProviderConnectionImage(icon))))
      ) {
        throwIpcError('INVALID_PARAMS', 'Invalid connection artwork');
      }
      if (provider.source === 'builtin') {
        await deps.setProviderPresentation(providerId, { name });
      } else {
        const id = storedCustomProviderId(providerId);
        await withCustomProviderMutation(id, async () => {
          assertRequestedOwner(requestedOwnerId, requestedOwnerGeneration);
          const current = await deps.getCustomProvider(id);
          assertRequestedOwner(requestedOwnerId, requestedOwnerGeneration);
          if (!current) throwIpcError('NOT_FOUND', 'Provider not found');
          const icons = icon === undefined ? {} : deps.readProviderConnectionIcons();
          const previousIcon = Object.hasOwn(icons, providerId) ? icons[providerId] : null;
          if (icon !== undefined) {
            await deps.setProviderConnectionIcon(providerId, icon as ConnectionArtwork | null);
          }
          if (!name || current.name === name) return;
          try {
            assertRequestedOwner(requestedOwnerId, requestedOwnerGeneration);
            if (!(await deps.updateCustomProvider(id, { ...current, name }))) {
              throwIpcError('NOT_FOUND', 'Provider not found');
            }
          } catch (error) {
            assertRequestedOwner(requestedOwnerId, requestedOwnerGeneration);
            if (icon !== undefined) {
              await deps.setProviderConnectionIcon(providerId, previousIcon ?? null);
            }
            throw error;
          }
          assertRequestedOwner(requestedOwnerId, requestedOwnerGeneration);
          await deps.refreshCustomProviders();
        });
      }
    } else if (value.action === 'remove' && provider.source === 'builtin') {
      if (provider.connected) throwIpcError('INVALID_PARAMS', 'Disconnect the provider first');
      await deps.setProviderPresentation(providerId, { removed: true });
    } else if (value.action === 'restore' && provider.source === 'builtin') {
      await deps.setProviderPresentation(providerId, { removed: false });
    } else {
      throwIpcError('INVALID_PARAMS', 'Invalid presentation action');
    }
    assertRequestedOwner(requestedOwnerId, requestedOwnerGeneration);
    deps.broadcastChanged();
  };

  const setModelDisable = async (input: unknown): Promise<{ ok: true }> => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throwIpcError('INVALID_PARAMS', 'invalid input');
    }
    const i = input as Record<string, unknown>;
    if (
      typeof i.providerId !== 'string' ||
      i.providerId.length === 0 ||
      i.providerId.length > MAX_DISABLE_ID_LENGTH
    ) {
      throwIpcError('INVALID_PARAMS', 'providerId required');
    }
    if (
      i.kind !== 'model' &&
      i.kind !== 'provider' &&
      i.kind !== 'provider-hidden' &&
      i.kind !== 'reset'
    ) {
      throwIpcError(
        'INVALID_PARAMS',
        'kind must be "model", "provider", "provider-hidden" or "reset"',
      );
    }
    if (
      i.remoteDeviceId !== undefined &&
      ((i.kind !== 'provider' && i.kind !== 'provider-hidden') ||
        typeof i.remoteDeviceId !== 'string' ||
        !i.remoteDeviceId ||
        i.remoteDeviceId.length > MAX_DISABLE_ID_LENGTH ||
        isProviderShareAgentDeviceId(i.remoteDeviceId))
    ) {
      throwIpcError('INVALID_PARAMS', 'invalid remote provider disable target');
    }
    const disableKey =
      typeof i.remoteDeviceId === 'string'
        ? remoteProviderDisableKey(i.remoteDeviceId, i.providerId)
        : i.providerId;
    if (i.kind === 'provider-hidden') {
      if (typeof i.hidden !== 'boolean') throwIpcError('INVALID_PARAMS', 'hidden required');
    } else if (i.kind !== 'reset' && typeof i.disabled !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'disabled required');
    }
    if (
      i.kind === 'model' &&
      (!Array.isArray(i.modelIds) ||
        i.modelIds.length === 0 ||
        i.modelIds.length > MAX_DISABLE_MODEL_IDS ||
        i.modelIds.some(
          (id) => typeof id !== 'string' || id.length === 0 || id.length > MAX_DISABLE_ID_LENGTH,
        ))
    ) {
      throwIpcError('INVALID_PARAMS', 'modelIds must be a bounded non-empty string[]');
    }

    const ownerAtIngress = deps.currentOwnerSession();
    const assertSameOwner = (): void => {
      assertRequestedOwner(
        ownerAtIngress.dataOwnerId,
        ownerAtIngress.generation,
        'active account changed before persisting model disable override',
      );
    };

    const requireCatalogProvider = async (providerId: string): Promise<ProviderView> => {
      if (typeof i.remoteDeviceId === 'string') {
        throwIpcError('INVALID_PARAMS', `unknown providerId "${providerId}"`);
      }
      const catalog = await deps.listProviders();
      const provider = catalog.find((p) => p.id === providerId);
      if (!provider) throwIpcError('INVALID_PARAMS', `unknown providerId "${providerId}"`);
      return provider;
    };

    const persist = (write: () => void): void => {
      try {
        write();
      } catch (err) {
        deps.logWarn?.('model disable override persist failed', {
          providerId: i.providerId,
          kind: i.kind,
          error: err instanceof Error ? err.message : String(err),
        });
        throwIpcError('INTERNAL', 'failed to persist model disable override');
      }
    };

    return enqueueDisableWrite(async () => {
      if (i.kind === 'reset') {
        assertSameOwner();
        persist(() => deps.clearProviderDisableOverrides(i.providerId as string));
        deps.broadcastChanged();
        return { ok: true };
      }
      if (i.kind === 'provider-hidden') {
        if (i.hidden) await requireCatalogProvider(i.providerId as string);
        assertSameOwner();
        persist(() => deps.setProviderHidden(disableKey, i.hidden as boolean));
        deps.broadcastChanged();
        return { ok: true };
      }
      if (i.kind === 'model') {
        const modelIds = i.modelIds as string[];
        if (i.disabled) {
          const provider = await requireCatalogProvider(i.providerId as string);
          const known = new Set<string>();
          for (const list of Object.values(provider.models)) {
            for (const m of list ?? []) known.add(m.id);
          }
          for (const m of provider.imageModels ?? []) known.add(m.id);
          for (const m of provider.videoModels ?? []) known.add(m.id);
          for (const m of provider.audioModels ?? []) known.add(m.id);
          for (const m of provider.evaluationModels ?? []) known.add(m.id);
          for (const m of provider.embeddingModels ?? []) known.add(m.id);
          const unknown = modelIds.filter((id) => !known.has(id));
          if (unknown.length > 0) {
            throwIpcError(
              'INVALID_PARAMS',
              `unknown modelIds for provider "${i.providerId}": ${unknown.slice(0, 5).join(', ')}`,
            );
          }
        }
        assertSameOwner();
        persist(() =>
          deps.setModelsDisabled(i.providerId as string, modelIds, i.disabled as boolean),
        );
      } else {
        if (i.disabled) await requireCatalogProvider(i.providerId as string);
        assertSameOwner();
        persist(() => deps.setProviderDisabled(disableKey, i.disabled as boolean));
      }
      deps.broadcastChanged();
      return { ok: true };
    });
  };

  return {
    setProviderOrder,
    setProviderPresentation,
    setModelDisable,
  };
}
