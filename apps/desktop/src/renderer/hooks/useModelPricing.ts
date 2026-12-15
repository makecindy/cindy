import { useEffect, useState } from 'react';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { ModelPriceQuote, ModelPricingCatalog } from '../../shared/regionalMoney';

type PricingKind = 'gateway' | 'reference';

interface PricingState {
  owner: DataOwnerGeneration | null;
  cache: ModelPricingCatalog | null;
  loaded: boolean;
  inflight: Promise<ModelPricingCatalog | null> | null;
  revision: number;
}

interface PricingSnapshot {
  ownerGeneration: number;
  pricing: ModelPricingCatalog | null;
}

const gatewayState: PricingState = {
  owner: null,
  cache: null,
  loaded: false,
  inflight: null,
  revision: 0,
};
const referenceState: PricingState = {
  owner: null,
  cache: null,
  loaded: false,
  inflight: null,
  revision: 0,
};

function stateBelongsToOwner(state: PricingState, owner: DataOwnerGeneration): boolean {
  return (
    state.owner?.dataOwnerId === owner.dataOwnerId && state.owner.generation === owner.generation
  );
}

function stateFor(kind: PricingKind, owner: DataOwnerGeneration): PricingState {
  const state = kind === 'gateway' ? gatewayState : referenceState;
  if (!stateBelongsToOwner(state, owner)) {
    state.owner = owner;
    state.cache = null;
    state.loaded = false;
    state.inflight = null;
    state.revision += 1;
  }
  return state;
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isValidQuote(
  value: unknown,
  providerId: string,
  catalogKey: string,
  kind: PricingKind,
): value is ModelPriceQuote {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const quote = value as Partial<ModelPriceQuote>;
  const modelId = kind === 'reference' ? catalogKey.split('\u0000', 1)[0] : catalogKey;
  const sourceMatches =
    kind === 'gateway'
      ? providerId === 'xd' && quote.source === 'gateway' && quote.approximate === false
      : providerId !== 'xd' && quote.source !== 'gateway' && quote.approximate === true;
  return (
    quote.providerId === providerId &&
    quote.modelId === modelId &&
    (quote.currency === 'CNY' || quote.currency === 'USD') &&
    sourceMatches &&
    isNonNegativeFinite(quote.inputPerMtok) &&
    isNonNegativeFinite(quote.outputPerMtok) &&
    (quote.cacheReadPerMtok === undefined || isNonNegativeFinite(quote.cacheReadPerMtok)) &&
    (quote.cacheCreatePerMtok === undefined || isNonNegativeFinite(quote.cacheCreatePerMtok))
  );
}

function isValidCatalog(value: unknown, kind: PricingKind): value is ModelPricingCatalog {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.entries(value as Record<string, unknown>).every(
    ([providerId, rawModels]) =>
      !!providerId &&
      !!rawModels &&
      typeof rawModels === 'object' &&
      !Array.isArray(rawModels) &&
      Object.entries(rawModels as Record<string, unknown>).every(([modelId, quote]) =>
        isValidQuote(quote, providerId, modelId, kind),
      ),
  );
}

function pricingApi(): {
  getModelPricing?: () => Promise<unknown>;
  getReferenceModelPricing?: () => Promise<unknown>;
  onModelPricingChanged?: (listener: (pricing: unknown) => void) => () => void;
  onReferenceModelPricingChanged?: (listener: (pricing: unknown) => void) => () => void;
} | null {
  return (
    (
      window as unknown as {
        electronAPI?: { maker?: { usage?: ReturnType<typeof pricingApi> } };
      }
    ).electronAPI?.maker?.usage ?? null
  );
}

function readPricing(kind: PricingKind): Promise<unknown> {
  const api = pricingApi();
  const read = kind === 'gateway' ? api?.getModelPricing : api?.getReferenceModelPricing;
  if (typeof read !== 'function') return Promise.resolve(null);
  try {
    return Promise.resolve(read.call(api));
  } catch {
    return Promise.resolve(null);
  }
}

function subscribePricing(kind: PricingKind, listener: (pricing: unknown) => void): () => void {
  const api = pricingApi();
  const subscribe =
    kind === 'gateway' ? api?.onModelPricingChanged : api?.onReferenceModelPricingChanged;
  if (typeof subscribe !== 'function') return () => {};
  try {
    return subscribe.call(api, listener) ?? (() => {});
  } catch {
    return () => {};
  }
}

function load(
  kind: PricingKind,
  state: PricingState,
  owner: DataOwnerGeneration,
): Promise<ModelPricingCatalog | null> {
  if (!stateBelongsToOwner(state, owner) || !isDataOwnerGenerationCurrent(owner)) {
    return Promise.resolve(null);
  }
  if (state.loaded) return Promise.resolve(state.cache);
  if (!state.inflight) {
    const revisionAtStart = state.revision;
    const flight = readPricing(kind)
      .then((result) => {
        if (
          !stateBelongsToOwner(state, owner) ||
          !isDataOwnerGenerationCurrent(owner)
        ) {
          return null;
        }
        if (state.revision !== revisionAtStart) return state.cache;
        state.loaded = true;
        state.cache = isValidCatalog(result, kind) ? result : null;
        return state.cache;
      })
      .catch(() => {
        if (
          !stateBelongsToOwner(state, owner) ||
          !isDataOwnerGenerationCurrent(owner)
        ) {
          return null;
        }
        if (state.revision !== revisionAtStart) return state.cache;
        state.loaded = true;
        state.cache = null;
        return null;
      });
    state.inflight = flight;
    void flight.finally(() => {
      if (state.inflight === flight) state.inflight = null;
    });
  }
  return state.inflight;
}

function usePricing(kind: PricingKind): ModelPricingCatalog | null {
  const owner = getDataOwnerGeneration();
  const source = stateFor(kind, owner);
  const [snapshot, setSnapshot] = useState<PricingSnapshot>(() => ({
    ownerGeneration: owner.generation,
    pricing: source.cache,
  }));

  useEffect(() => {
    let active = true;
    setSnapshot({ ownerGeneration: owner.generation, pricing: source.cache });
    const unsubscribe = subscribePricing(kind, (next) => {
      if (!stateBelongsToOwner(source, owner) || !isDataOwnerGenerationCurrent(owner)) return;
      source.revision += 1;
      source.loaded = true;
      source.cache = isValidCatalog(next, kind) ? next : null;
      if (active) {
        setSnapshot({ ownerGeneration: owner.generation, pricing: source.cache });
      }
    });
    void load(kind, source, owner).then((result) => {
      if (active && stateBelongsToOwner(source, owner) && isDataOwnerGenerationCurrent(owner)) {
        setSnapshot({ ownerGeneration: owner.generation, pricing: result });
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [kind, owner, source]);

  return snapshot.ownerGeneration === owner.generation ? snapshot.pricing : source.cache;
}

export function useGatewayModelPricing(): ModelPricingCatalog | null {
  return usePricing('gateway');
}

export function useReferenceModelPricing(): ModelPricingCatalog | null {
  return usePricing('reference');
}
