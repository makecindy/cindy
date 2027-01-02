import { modelsWithoutStalePaymentUpsell } from '../../../desktop/src/main/model-access/modelsSyncRefresh.js';

const CACHE_MS = 5 * 60_000;

const HELD_MODELS = Object.freeze({
  failed: Object.freeze({ authoritative: false, preservePaymentRequiredRoutes: true }),
  cleared: Object.freeze({ authoritative: false, suppressEmbeddingFallback: true }),
});

/** Refresh account facts only. The shared catalog owns provider projection.
 * @param {{ readProviders: (connected: boolean, onByokUnavailable: () => void) => Promise<import('@cindy/model-providers').ProviderView[]>, fetchModels: (gateway: {endpoint: string, credential: string}, signal?: AbortSignal) => Promise<any[] | {models: any[], exchangeRate: unknown}>, applyModels: (models: any[], options: {authoritative: boolean, preservePaymentRequiredRoutes?: boolean, suppressEmbeddingFallback?: boolean}) => void, readModels: () => readonly any[], markModelsUnknown?: () => void, readOwner?: () => { dataOwnerId: string | null, generation: number, pending: boolean }, applyPricedModels?: (models: any[], ownerId: string | undefined, options?: { persist?: boolean }) => void, readHoldGeneration?: () => number, applyExchangeRate?: (rate: unknown) => void, trackModelsSync?: (sync: Promise<unknown>) => void, isProfileHeld?: () => boolean, readProviderOrder?: () => string[], readModelVisibilityOverrides?: (providers: readonly import('@cindy/model-providers').ProviderView[]) => Record<string, boolean>, readDisabledProviders?: () => Record<string, boolean>, readHiddenProviders?: () => Record<string, boolean> }} deps
 *
 * `applyPricedModels` receives the XD price projection's input where the desktop's applyGatewayModels
 * replaces it (model-access/index.ts): a successful /models round and an account boundary (an empty
 * list). `applyModels` also runs on every read between rounds and after a failed round, where the
 * desktop keeps its last prices. `trackModelsSync` gets each round in flight, as the desktop's
 * trackGatewayModelPricingSync does, so billing waits briefly for it. An account boundary crossed
 * while the desktop holds this profile passes { persist: false }: the process drops the previous
 * account's list and prices from memory so the next account cannot read them, without touching the
 * price snapshot or the ledger-currency files the desktop owns during the hold.
 *
 * The returned function also takes the account's credential status (`noteCredentialStatus`, fed by
 * the Host model access as the desktop's credential sync feeds model-access/index.ts onStatusChange);
 * while it holds them, reads apply its empty list instead of the cached one and start no round.
 */
export function createProviderCatalog({ readProviders, fetchModels, applyModels, readModels, markModelsUnknown, readOwner, applyPricedModels, trackModelsSync, isProfileHeld, readHoldGeneration, applyExchangeRate, readProviderOrder, readModelVisibilityOverrides, readDisabledProviders, readHiddenProviders }) {
  let cached = null;
  let flight = null;
  let activeIdentity = null;
  let activeKey = null;
  let credentialHold = null;
  async function listProviders(options) {
    const initial = readOwner?.();
    const owner = { dataOwnerId: options.ownerId ?? null, ownerGeneration: initial?.generation ?? options.ownerGeneration ?? 0 };
    const identity = JSON.stringify([owner.dataOwnerId, owner.ownerGeneration, options.gateway?.endpoint]);
    const key = JSON.stringify([identity, options.gateway?.credential]);
    const generation = readHoldGeneration?.();
    const checkOwner = () => {
      options.signal?.throwIfAborted();
      const current = readOwner?.();
      if (current && (current.pending || current.dataOwnerId !== owner.dataOwnerId || current.generation !== owner.ownerGeneration))
        throw new Error('PROVIDER_OWNER_CHANGED');
    };
    const assertBeforeCommit = () => {
      checkOwner();
      if (readHoldGeneration?.() !== generation) throw new Error('PROVIDER_HOLD_CHANGED');
      options.assertBeforeCommit?.();
    };
    assertBeforeCommit();
    if (activeIdentity !== identity) {
      if (activeIdentity !== null) {
        cached = null;
        applyModels([], { authoritative: false, suppressEmbeddingFallback: true });
        applyPricedModels?.(
          [],
          owner.dataOwnerId ?? undefined,
          isProfileHeld?.() ? { persist: false } : undefined,
        );
      }
      activeIdentity = identity;
    }
    if (activeKey !== key) {
      activeKey = key;
      if (cached) cached = { ...cached, at: -Infinity };
    }
    const check = () => {
      checkOwner();
      if (activeKey !== key) throw new Error('PROVIDER_CONNECTION_CHANGED');
    };
    let published = false;
    let error;
    if (options.gateway && !credentialHold && !isProfileHeld?.()
      && (!cached || Date.now() - cached.at >= CACHE_MS || options.force)) {
      if (flight?.key !== key || flight.generation !== generation || flight.scope !== options.assertBeforeCommit || flight.signal !== options.signal) {
        markModelsUnknown?.();
        const pending = { key, generation, scope: options.assertBeforeCommit, signal: options.signal, promise: null };
        pending.promise = Promise.resolve().then(() => {
          check();
          assertBeforeCommit();
          return options.signal ? fetchModels(options.gateway, options.signal) : fetchModels(options.gateway);
        }).then(result => {
          check();
          assertBeforeCommit();
          if (credentialHold) return;
          if (isProfileHeld?.()) {
            if (cached) cached = { ...cached, at: -Infinity };
            return;
          }
          const models = Array.isArray(result) ? result : result.models;
          if (!Array.isArray(result)) applyExchangeRate?.(result.exchangeRate);
          cached = { at: Date.now(), models };
          applyPricedModels?.(models, owner.dataOwnerId ?? undefined);
          if (options.assertBeforeCommit) {
            applyModels(models, { authoritative: true, suppressEmbeddingFallback: false });
            return true;
          }
        }).finally(() => { if (flight === pending) flight = null; });
        flight = pending;
        trackModelsSync?.(pending.promise);
      }
      try { published = await flight.promise === true; }
      catch {
        check();
        assertBeforeCommit();
        if (cached) cached = { ...cached, at: -Infinity };
        error = 'Model access could not be refreshed. Try again.';
      }
    }
    check();
    if (!published) {
      assertBeforeCommit();
      if (credentialHold) {
        applyModels([], HELD_MODELS[credentialHold]);
      } else if (error) {
        applyModels(modelsWithoutStalePaymentUpsell(readModels()), { authoritative: false, preservePaymentRequiredRoutes: true });
      } else {
        applyModels(cached?.models ?? [], { authoritative: Boolean(cached), suppressEmbeddingFallback: !cached });
      }
    }
    let byokReadUnavailable = false;
    const providers = await readProviders(Boolean(options.gateway), () => { byokReadUnavailable = true; });
    check();
    const providerOrder = readProviderOrder ? readProviderOrder() : providers.map(provider => provider.id);
    const modelVisibilityOverrides = readModelVisibilityOverrides ? readModelVisibilityOverrides(providers) : undefined;
    const disabledProviders = readDisabledProviders ? readDisabledProviders() : undefined;
    const hiddenProviders = readHiddenProviders ? readHiddenProviders() : undefined;
    return {
      ...owner,
      ...(byokReadUnavailable ? { byokReadUnavailable } : {}),
      providers,
      providerOrder,
      ...(modelVisibilityOverrides !== undefined ? { modelVisibilityOverrides } : {}),
      ...(disabledProviders !== undefined ? { disabledProviders } : {}),
      ...(hiddenProviders !== undefined ? { hiddenProviders } : {}),
      ...(error ? { error } : {}),
    };
  }
  /**
   * As the desktop's credential status handler (model-access/index.ts getSync onStatusChange): failed,
   * disabled, unsupported and idle clear the XD models (HELD_MODELS) and replace the XD prices with an
   * empty list, so a failed account's models and prices no longer show; ok brings them back through the
   * next /models round. Until ok no round starts (the key may be dead: disabled and unsupported never
   * come back without a new sync), and a round already in flight is dropped. The desktop starts the
   * round on ok itself (scheduleModelsSync); the Host's catalog is read on demand, so ok marks the last
   * round stale and the next read fetches. The desktop also clears its account tier here; the Host
   * keeps none (it reads only the models of a /models response).
   * @param {{ state: string }} status
   */
  listProviders.noteCredentialStatus = status => {
    if (status.state === 'ok') {
      if (!credentialHold) return;
      credentialHold = null;
      if (cached) cached = { ...cached, at: -Infinity };
      return;
    }
    const hold = status.state === 'failed' ? 'failed'
      : ['disabled', 'unsupported', 'idle'].includes(status.state) ? 'cleared' : null;
    if (!hold) return;
    credentialHold = hold;
    cached = null;
    applyModels([], HELD_MODELS[hold]);
    applyPricedModels?.([], undefined);
  };
  listProviders.invalidateModelsCache = () => {
    if (cached) cached = { ...cached, at: -Infinity };
  };
  return listProviders;
}
