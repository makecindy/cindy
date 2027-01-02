import { inspectSettingsJson, isSettingsRecord } from '../maker-host/inspect-settings-json.js';
import { validateOptionalSettingsFields } from '../maker-host/settings-inspection.js';
import path from 'node:path';

import type { AgentKind, ModelRegistry, Provider } from '@cindy/model-providers';

import { modelPricingKey } from '../../shared/modelPriceQuote.js';
import {
  DEEPSEEK_TIME_OF_USE_SCHEDULE,
  isTimeOfUseSchedule,
} from '../../shared/deepseekTimeOfUse.js';
import {
  accountReferencePriceQuote as providerReferencePriceQuote,
  accountModelCostQuote,
  blocksStaticModelCostFallback,
  isOfficialDeepSeekDirectTarget,
  providerRegistryTariffEndedAt,
  providerSnapshotReferencePriceQuote,
} from './accountReferencePrice.js';
import type {
  ModelPriceOverrideDesiredQuote,
  ModelPriceOverrideTarget,
  ModelPriceOverrideValues,
  ModelPriceOverrideView,
  ModelPriceTimeOfUseOverride,
} from '../../shared/modelPriceOverride.js';
import type {
  ModelPriceQuote,
  ModelPricingCatalog,
  MoneyCurrency,
} from '../../shared/regionalMoney.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { createOverrideSettingsFile, portableOverrideSettings, type OverrideSettingsCommitOptions } from '../maker-host/override-settings-file.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { currentLedgerCurrency } from './ledgerCurrency.js';

const log = desktopMakerLogger.child('model-price-overrides');
const STORE_VERSION = 1;
const MAX_ENTRIES = 4096;

interface ComparablePrice {
  currency: MoneyCurrency;
  inputPerMtok: number;
  outputPerMtok: number;
  cacheReadPerMtok: number | null;
  cacheCreatePerMtok: number | null;
  inputTokenPriceBands?: ModelPriceQuote['inputTokenPriceBands'];
}

interface StoredModelPriceOverride extends ModelPriceOverrideTarget {
  values: ModelPriceOverrideValues;
  baseReference: ComparablePrice | null;
  updatedAt: string;
}

interface ModelPriceOverridePrefs {
  version: typeof STORE_VERSION;
  entries: Record<string, StoredModelPriceOverride>;
}

const DEFAULTS: ModelPriceOverridePrefs = { version: STORE_VERSION, entries: {} };

function isAgent(value: unknown): value is AgentKind {
  return value === 'claude-code' || value === 'codex' || value === 'pi';
}

function isCurrency(value: unknown): value is MoneyCurrency {
  return value === 'USD' || value === 'CNY';
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function overrideKey(target: ModelPriceOverrideTarget): string {
  return JSON.stringify([target.providerId, target.agent, target.modelId]);
}

function normalizeNullablePrice(value: unknown): number | null | undefined {
  return value === null || finiteNonNegative(value) ? value : undefined;
}

function normalizeTimeOfUse(value: unknown): ModelPriceTimeOfUseOverride | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (!isTimeOfUseSchedule(raw.schedule)) return undefined;
  if (!raw.offPeak || typeof raw.offPeak !== 'object' || Array.isArray(raw.offPeak)) return undefined;
  const rawOffPeak = raw.offPeak as Record<string, unknown>;
  if (!finiteNonNegative(rawOffPeak.inputPerMtok) || !finiteNonNegative(rawOffPeak.outputPerMtok)) {
    return undefined;
  }
  const cacheRead = normalizeNullablePrice(rawOffPeak.cacheReadPerMtok);
  const cacheCreate = normalizeNullablePrice(rawOffPeak.cacheCreatePerMtok);
  return {
    schedule: raw.schedule,
    offPeak: {
      inputPerMtok: rawOffPeak.inputPerMtok,
      outputPerMtok: rawOffPeak.outputPerMtok,
      ...(cacheRead !== undefined ? { cacheReadPerMtok: cacheRead } : {}),
      ...(cacheCreate !== undefined ? { cacheCreatePerMtok: cacheCreate } : {}),
    },
  };
}

function isValidTimeOfUseRecord(value: unknown): boolean {
  if (!isSettingsRecord(value)) return false;
  if (!isTimeOfUseSchedule(value.schedule) || !isSettingsRecord(value.offPeak)) return false;
  const offPeak = value.offPeak;
  if (!finiteNonNegative(offPeak.inputPerMtok) || !finiteNonNegative(offPeak.outputPerMtok)) {
    return false;
  }
  for (const field of ['cacheReadPerMtok', 'cacheCreatePerMtok'] as const) {
    const candidate = offPeak[field];
    if (candidate !== undefined && candidate !== null && !finiteNonNegative(candidate)) {
      return false;
    }
  }
  for (const key of Object.keys(value)) {
    if (key !== 'schedule' && key !== 'offPeak') return false;
  }
  for (const key of Object.keys(offPeak)) {
    if (
      key !== 'inputPerMtok' &&
      key !== 'outputPerMtok' &&
      key !== 'cacheReadPerMtok' &&
      key !== 'cacheCreatePerMtok'
    ) {
      return false;
    }
  }
  return true;
}

function normalizeValues(value: unknown): ModelPriceOverrideValues | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const values: ModelPriceOverrideValues = {};
  if (isCurrency(raw.currency)) values.currency = raw.currency;
  if (finiteNonNegative(raw.inputPerMtok)) values.inputPerMtok = raw.inputPerMtok;
  if (finiteNonNegative(raw.outputPerMtok)) values.outputPerMtok = raw.outputPerMtok;
  const cacheRead = normalizeNullablePrice(raw.cacheReadPerMtok);
  const cacheCreate = normalizeNullablePrice(raw.cacheCreatePerMtok);
  if (cacheRead !== undefined) values.cacheReadPerMtok = cacheRead;
  if (cacheCreate !== undefined) values.cacheCreatePerMtok = cacheCreate;
  const timeOfUse = normalizeTimeOfUse(raw.timeOfUse);
  if (timeOfUse) values.timeOfUse = timeOfUse;
  return Object.keys(values).length > 0 ? values : null;
}

function normalizeComparable(value: unknown): ComparablePrice | null | undefined {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    !isCurrency(raw.currency) ||
    !finiteNonNegative(raw.inputPerMtok) ||
    !finiteNonNegative(raw.outputPerMtok)
  ) {
    return undefined;
  }
  const inputTokenPriceBands = Array.isArray(raw.inputTokenPriceBands)
    ? raw.inputTokenPriceBands
        .map((value) => normalizeComparableBand(value))
        .filter((value): value is NonNullable<typeof value> => value !== undefined)
    : undefined;
  return {
    currency: raw.currency,
    inputPerMtok: raw.inputPerMtok,
    outputPerMtok: raw.outputPerMtok,
    cacheReadPerMtok: finiteNonNegative(raw.cacheReadPerMtok) ? raw.cacheReadPerMtok : null,
    cacheCreatePerMtok: finiteNonNegative(raw.cacheCreatePerMtok) ? raw.cacheCreatePerMtok : null,
    ...(inputTokenPriceBands?.length ? { inputTokenPriceBands } : {}),
  };
}

function normalizeComparableBand(
  value: unknown,
): NonNullable<ModelPriceQuote['inputTokenPriceBands']>[number] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  if (
    !finiteNonNegative(raw.minInputTokens) ||
    (raw.maxInputTokens !== undefined &&
      (!finiteNonNegative(raw.maxInputTokens) || raw.maxInputTokens <= raw.minInputTokens))
  ) {
    return undefined;
  }
  const band: NonNullable<ModelPriceQuote['inputTokenPriceBands']>[number] = {
    minInputTokens: raw.minInputTokens,
    ...(raw.maxInputTokens !== undefined ? { maxInputTokens: raw.maxInputTokens as number } : {}),
  };
  for (const field of [
    'inputPerMtok',
    'outputPerMtok',
    'cacheReadPerMtok',
    'cacheCreatePerMtok',
  ] as const) {
    if (finiteNonNegative(raw[field])) band[field] = raw[field];
  }
  return band;
}

function normalize(raw: unknown): ModelPriceOverridePrefs {
  const entries: Record<string, StoredModelPriceOverride> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { version: STORE_VERSION, entries: {} };
  }
  const source = (raw as { entries?: unknown }).entries;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return { version: STORE_VERSION, entries: {} };
  }
  let count = 0;
  for (const value of Object.values(source as Record<string, unknown>)) {
    if (count >= MAX_ENTRIES) break;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const record = value as Record<string, unknown>;
    const values = normalizeValues(record.values);
    const baseReference = normalizeComparable(record.baseReference);
    if (
      typeof record.providerId !== 'string' ||
      !record.providerId ||
      record.providerId.length > 256 ||
      !isAgent(record.agent) ||
      typeof record.modelId !== 'string' ||
      !record.modelId ||
      record.modelId.length > 256 ||
      !values ||
      baseReference === undefined ||
      typeof record.updatedAt !== 'string'
    ) {
      continue;
    }
    const normalized: StoredModelPriceOverride = {
      providerId: record.providerId,
      agent: record.agent,
      modelId: record.modelId,
      values,
      baseReference,
      updatedAt: record.updatedAt,
    };
    entries[overrideKey(normalized)] = normalized;
    count += 1;
  }
  return { version: STORE_VERSION, entries };
}

const store = createOverrideSettingsFile<ModelPriceOverridePrefs>({
  filePath: () => ownerScopedUserDataPath('model-price-overrides.json'),
  defaults: DEFAULTS,
  normalize,
  log,
  label: 'model-price-overrides',
});

function comparable(quote: ModelPriceQuote | undefined): ComparablePrice | null {
  if (!quote) return null;
  return {
    currency: quote.currency,
    inputPerMtok: quote.inputPerMtok,
    outputPerMtok: quote.outputPerMtok,
    cacheReadPerMtok: quote.cacheReadPerMtok ?? null,
    cacheCreatePerMtok: quote.cacheCreatePerMtok ?? null,
    ...(quote.inputTokenPriceBands
      ? {
          inputTokenPriceBands: quote.inputTokenPriceBands.map((band) => {
            const { cacheCreate1hPerMtok, ...comparableBand } = band;
            void cacheCreate1hPerMtok;
            return comparableBand;
          }),
        }
      : {}),
  };
}

function sameComparable(a: ComparablePrice | null, b: ComparablePrice | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function sparseValues(
  desired: ModelPriceOverrideDesiredQuote,
  reference: ComparablePrice | null,
): ModelPriceOverrideValues {
  const timeOfUse = desired.timeOfUse ? normalizeTimeOfUse(desired.timeOfUse) : undefined;
  if (!reference) {
    return {
      currency: desired.currency,
      inputPerMtok: desired.inputPerMtok,
      outputPerMtok: desired.outputPerMtok,
      ...(desired.cacheReadPerMtok !== undefined ? { cacheReadPerMtok: desired.cacheReadPerMtok } : {}),
      ...(desired.cacheCreatePerMtok !== undefined ? { cacheCreatePerMtok: desired.cacheCreatePerMtok } : {}),
      ...(timeOfUse ? { timeOfUse } : {}),
    };
  }
  const values: ModelPriceOverrideValues = {};
  const currencyChanged = desired.currency !== reference.currency;
  if (currencyChanged) values.currency = desired.currency;
  if (currencyChanged || timeOfUse) {
    values.inputPerMtok = desired.inputPerMtok;
    values.outputPerMtok = desired.outputPerMtok;
    values.cacheReadPerMtok = desired.cacheReadPerMtok ?? null;
    values.cacheCreatePerMtok = desired.cacheCreatePerMtok ?? null;
    if (timeOfUse) values.timeOfUse = timeOfUse;
    return values;
  }
  if (desired.inputPerMtok !== reference.inputPerMtok) {
    values.inputPerMtok = desired.inputPerMtok;
  }
  if (desired.outputPerMtok !== reference.outputPerMtok) {
    values.outputPerMtok = desired.outputPerMtok;
  }
  if ((desired.cacheReadPerMtok ?? null) !== reference.cacheReadPerMtok) {
    values.cacheReadPerMtok = desired.cacheReadPerMtok ?? null;
  }
  if ((desired.cacheCreatePerMtok ?? null) !== reference.cacheCreatePerMtok) {
    values.cacheCreatePerMtok = desired.cacheCreatePerMtok ?? null;
  }
  return values;
}

function mergedQuote(
  target: ModelPriceOverrideTarget,
  reference: ModelPriceQuote | undefined,
  values: ModelPriceOverrideValues | undefined,
  baseReference?: ComparablePrice | null,
  allowTimeOfUse = false,
): ModelPriceQuote | undefined {
  if (!values) return reference;
  const savedBaseQuote: ModelPriceQuote | undefined = baseReference
    ? {
        providerId: target.providerId,
        modelId: target.modelId,
        source: reference?.source ?? ('provider-reference' as const),
        approximate: reference?.approximate ?? true,
        currency: baseReference.currency,
        inputPerMtok: baseReference.inputPerMtok,
        outputPerMtok: baseReference.outputPerMtok,
        ...(baseReference.cacheReadPerMtok !== null
          ? { cacheReadPerMtok: baseReference.cacheReadPerMtok }
          : {}),
        ...(baseReference.cacheCreatePerMtok !== null
          ? { cacheCreatePerMtok: baseReference.cacheCreatePerMtok }
          : {}),
        ...(baseReference.inputTokenPriceBands
          ? { inputTokenPriceBands: baseReference.inputTokenPriceBands }
          : {}),
      }
    : undefined;
  const reAnchorBandValue = (
    bandValue: number | undefined,
    savedBaseValue: number | undefined,
    referenceValue: number | undefined,
  ): number | undefined => {
    if (bandValue === undefined) return undefined;
    return savedBaseValue !== undefined && savedBaseValue > 0 && referenceValue !== undefined
      ? (bandValue / savedBaseValue) * referenceValue
      : bandValue;
  };
  const bandPreservingReference =
    savedBaseQuote?.inputTokenPriceBands !== undefined &&
    reference &&
    values.currency === undefined &&
    savedBaseQuote.currency === reference.currency &&
    reference.inputTokenPriceBands === undefined
      ? {
          ...reference,
          inputTokenPriceBands: savedBaseQuote.inputTokenPriceBands.map((band) => ({
            ...band,
            inputPerMtok: reAnchorBandValue(
              band.inputPerMtok,
              savedBaseQuote.inputPerMtok,
              reference.inputPerMtok,
            ),
            outputPerMtok: reAnchorBandValue(
              band.outputPerMtok,
              savedBaseQuote.outputPerMtok,
              reference.outputPerMtok,
            ),
            cacheReadPerMtok: reAnchorBandValue(
              band.cacheReadPerMtok,
              savedBaseQuote.cacheReadPerMtok,
              reference.cacheReadPerMtok,
            ),
            cacheCreatePerMtok: reAnchorBandValue(
              band.cacheCreatePerMtok,
              savedBaseQuote.cacheCreatePerMtok,
              reference.cacheCreatePerMtok,
            ),
          })),
        }
      : undefined;
  const mergeReference =
    bandPreservingReference ??
    (savedBaseQuote &&
    (!reference ||
      (values.currency === undefined && savedBaseQuote.currency !== reference.currency))
      ? savedBaseQuote
      : reference);
  const currency = values.currency ?? mergeReference?.currency;
  const inputPerMtok = values.inputPerMtok ?? mergeReference?.inputPerMtok;
  const outputPerMtok = values.outputPerMtok ?? mergeReference?.outputPerMtok;
  if (!currency || inputPerMtok === undefined || outputPerMtok === undefined) return undefined;
  const cacheReadPerMtok =
    values.cacheReadPerMtok === null
      ? undefined
      : (values.cacheReadPerMtok ?? mergeReference?.cacheReadPerMtok);
  const cacheCreatePerMtok =
    values.cacheCreatePerMtok === null
      ? undefined
      : (values.cacheCreatePerMtok ?? mergeReference?.cacheCreatePerMtok);
  const projectBandValue = (
    bandValue: number | undefined,
    referenceValue: number | undefined,
    overrideValue: number,
  ): number | undefined => {
    if (bandValue === undefined) return undefined;
    return referenceValue !== undefined && referenceValue > 0
      ? (bandValue / referenceValue) * overrideValue
      : overrideValue;
  };
  const projectCacheCreate1h = (
    reference1h: number | undefined,
    reference5m: number | undefined,
  ): number | undefined => {
    if (values.cacheCreatePerMtok === null) return undefined;
    if (values.cacheCreatePerMtok === undefined) return reference1h;
    return projectBandValue(reference1h, reference5m, values.cacheCreatePerMtok);
  };
  const cacheCreate1hPerMtok = projectCacheCreate1h(
    mergeReference?.cacheCreate1hPerMtok,
    mergeReference?.cacheCreatePerMtok,
  );
  const inputTokenPriceBands = mergeReference?.inputTokenPriceBands?.map((band) => {
    const merged = { ...band };
    if (values.inputPerMtok !== undefined) {
      merged.inputPerMtok = projectBandValue(
        band.inputPerMtok,
        mergeReference.inputPerMtok,
        values.inputPerMtok,
      );
    }
    if (values.outputPerMtok !== undefined) {
      merged.outputPerMtok = projectBandValue(
        band.outputPerMtok,
        mergeReference.outputPerMtok,
        values.outputPerMtok,
      );
    }
    if (values.cacheReadPerMtok === null) delete merged.cacheReadPerMtok;
    else if (values.cacheReadPerMtok !== undefined) {
      merged.cacheReadPerMtok = projectBandValue(
        band.cacheReadPerMtok,
        mergeReference.cacheReadPerMtok,
        values.cacheReadPerMtok,
      );
    }
    if (values.cacheCreatePerMtok === null) delete merged.cacheCreatePerMtok;
    else if (values.cacheCreatePerMtok !== undefined) {
      merged.cacheCreatePerMtok = projectBandValue(
        band.cacheCreatePerMtok,
        mergeReference.cacheCreatePerMtok,
        values.cacheCreatePerMtok,
      );
    }
    const band1h = projectCacheCreate1h(
      band.cacheCreate1hPerMtok,
      mergeReference.cacheCreatePerMtok,
    );
    if (band1h === undefined) delete merged.cacheCreate1hPerMtok;
    else merged.cacheCreate1hPerMtok = band1h;
    return merged;
  });
  const timeOfUse =
    allowTimeOfUse && values.timeOfUse
      ? {
          schedule: values.timeOfUse.schedule,
          offPeak: {
            inputPerMtok: values.timeOfUse.offPeak.inputPerMtok,
            outputPerMtok: values.timeOfUse.offPeak.outputPerMtok,
            ...(values.timeOfUse.offPeak.cacheReadPerMtok !== undefined &&
            values.timeOfUse.offPeak.cacheReadPerMtok !== null
              ? { cacheReadPerMtok: values.timeOfUse.offPeak.cacheReadPerMtok }
              : {}),
            ...(values.timeOfUse.offPeak.cacheCreatePerMtok !== undefined &&
            values.timeOfUse.offPeak.cacheCreatePerMtok !== null
              ? { cacheCreatePerMtok: values.timeOfUse.offPeak.cacheCreatePerMtok }
              : {}),
          },
        }
      : undefined;
  return {
    providerId: target.providerId,
    modelId: target.modelId,
    currency,
    source: 'user-override',
    approximate: true,
    inputPerMtok,
    outputPerMtok,
    ...(inputTokenPriceBands ? { inputTokenPriceBands } : {}),
    ...(cacheReadPerMtok !== undefined ? { cacheReadPerMtok } : {}),
    ...(cacheCreatePerMtok !== undefined ? { cacheCreatePerMtok } : {}),
    ...(cacheCreatePerMtok !== undefined && cacheCreate1hPerMtok !== undefined
      ? { cacheCreate1hPerMtok }
      : {}),
    ...(mergeReference?.priority && mergeReference.currency === currency
      ? { priority: mergeReference.priority }
      : {}),
    ...(timeOfUse ? { timeOfUse } : {}),
  };
}

export function inspectModelPriceOverrides(root: string) {
  return inspectSettingsJson(path.join(root, 'model-price-overrides.json'), raw => {
    validateOptionalSettingsFields(raw, { version: value => value === STORE_VERSION, entries: isSettingsRecord });
    if (isSettingsRecord(raw.entries)) for (const record of Object.values(raw.entries)) {
      if (!isSettingsRecord(record) || !isSettingsRecord(record.values)) throw new Error('invalid price record');
      validateOptionalSettingsFields(record.values, { currency: isCurrency, inputPerMtok: finiteNonNegative,
        outputPerMtok: finiteNonNegative, cacheReadPerMtok: value => value === null || finiteNonNegative(value),
        cacheCreatePerMtok: value => value === null || finiteNonNegative(value),
        timeOfUse: isValidTimeOfUseRecord });
    }
    return normalize(raw);
  });
}

function readEntries(): Record<string, StoredModelPriceOverride> {
  store.invalidateIfChanged();
  return store.read().entries;
}

export function modelPriceOverrideReference(
  target: ModelPriceOverrideTarget,
  registry: ModelRegistry | null | undefined,
  displayedProvider?: Provider,
  at?: string,
): ModelPriceQuote | undefined {
  const { providerId, modelId, agent } = target;
  const provider = displayedProvider ?? getActiveCatalog().providers.find(candidate => candidate.id === providerId);
  const remote = provider
    ? providerSnapshotReferencePriceQuote(provider, modelId, registry, {
      agent, at, ...(provider.auth.method === 'oauth' && provider.auth.native ? { officialOnly: true } : {}),
    })
    : providerReferencePriceQuote(providerId, modelId, registry, { agent, at });
  if (remote) return remote;
  if (providerId === 'xd' || provider?.source !== 'user') return undefined;
  const model = provider.models[agent]?.find(candidate => candidate.id === modelId);
  if (
    !model?.cost ||
    blocksStaticModelCostFallback(provider, model, registry, agent, at) ||
    providerRegistryTariffEndedAt(provider, providerId, modelId, registry, at, agent)
  ) {
    return undefined;
  }
  return accountModelCostQuote(provider, model, agent);
}

function resolveOverrideProvider(
  providerId: string,
  displayedProvider?: Provider,
  providers?: readonly Provider[],
): Provider | undefined {
  return displayedProvider ?? (providers ?? getActiveCatalog().providers).find(candidate => candidate.id === providerId);
}

function sameTimeOfUse(
  quote: ModelPriceQuote['timeOfUse'],
  desired: ModelPriceOverrideDesiredQuote['timeOfUse'],
): boolean {
  const normalizedDesired = desired ? normalizeTimeOfUse(desired) : undefined;
  if (!quote && !normalizedDesired) return true;
  if (!quote || !normalizedDesired) return false;
  return (
    quote.schedule === normalizedDesired.schedule &&
    quote.offPeak.inputPerMtok === normalizedDesired.offPeak.inputPerMtok &&
    quote.offPeak.outputPerMtok === normalizedDesired.offPeak.outputPerMtok &&
    (quote.offPeak.cacheReadPerMtok ?? null) === (normalizedDesired.offPeak.cacheReadPerMtok ?? null) &&
    (quote.offPeak.cacheCreatePerMtok ?? null) === (normalizedDesired.offPeak.cacheCreatePerMtok ?? null)
  );
}

export class ModelPriceTimeOfUseUnsupportedError extends Error {
  constructor() {
    super('Time-of-use pricing is only available for direct DeepSeek API connections');
    this.name = 'ModelPriceTimeOfUseUnsupportedError';
  }
}

export function readModelPriceOverrideView(
  target: ModelPriceOverrideTarget,
  registry: ModelRegistry | null | undefined,
  displayedProvider?: Provider,
): ModelPriceOverrideView {
  const provider = resolveOverrideProvider(target.providerId, displayedProvider);
  const supportsTimeOfUse = isOfficialDeepSeekDirectTarget(provider, target.agent, target.modelId);
  const reference = modelPriceOverrideReference(target, registry, provider);
  const record = readEntries()[overrideKey(target)];
  const merged = mergedQuote(target, reference, record?.values, record?.baseReference, supportsTimeOfUse);
  return {
    target,
    editable: target.providerId !== 'xd',
    reference: reference ?? null,
    effective: merged ?? reference ?? null,
    override: record?.values ?? null,
    conflict: Boolean(record && !sameComparable(record.baseReference, comparable(reference))),
    registryUpdatedAt: registry?.updatedAt ?? null,
    allowedCurrencies: getHostModelPriceCurrencies(),
    ...(supportsTimeOfUse ? { timeOfUseSchedule: DEEPSEEK_TIME_OF_USE_SCHEDULE } : {}),
  };
}

export function setModelPriceOverride(
  target: ModelPriceOverrideTarget,
  desired: ModelPriceOverrideDesiredQuote,
  registry: ModelRegistry | null | undefined,
  displayedProvider?: Provider,
): void {
  if (target.providerId === 'xd') {
    throw new Error('Cindy AI Gateway pricing cannot be overridden');
  }
  const provider = resolveOverrideProvider(target.providerId, displayedProvider);
  if (desired.timeOfUse && !isOfficialDeepSeekDirectTarget(provider, target.agent, target.modelId)) {
    throw new ModelPriceTimeOfUseUnsupportedError();
  }
  const reference = modelPriceOverrideReference(target, registry, provider);
  const baseReference = comparable(reference);
  const values = sparseValues(desired, baseReference);
  const entries = { ...readEntries() };
  const key = overrideKey(target);
  if (Object.keys(values).length === 0) {
    if (key in entries) {
      delete entries[key];
      store.writePatch({ entries });
    }
    return;
  }
  if (!(key in entries) && Object.keys(entries).length >= MAX_ENTRIES) {
    throw new Error('model price override limit reached');
  }
  entries[key] = {
    ...target,
    values,
    baseReference,
    updatedAt: new Date().toISOString(),
  };
  store.writePatch({ entries });
}

export function clearModelPriceOverride(target: ModelPriceOverrideTarget): void {
  const entries = { ...readEntries() };
  const key = overrideKey(target);
  if (!(key in entries)) return;
  delete entries[key];
  store.writePatch({ entries });
}

export const getHostModelPriceStore = () => store;
export const getHostModelPriceCurrencies = (): MoneyCurrency[] =>
  currentLedgerCurrency() === 'USD' ? ['USD'] : ['USD', 'CNY'];
export async function commitHostModelPrices(
  entries: Array<ModelPriceOverrideTarget & ModelPriceOverrideDesiredQuote>,
  registry: ModelRegistry | null | undefined,
  options: OverrideSettingsCommitOptions,
) {
  return store.commitAtomic((current, rawOverrides) => {
    if (inspectModelPriceOverrides(ownerScopedUserDataPath()).status !== 'ready') throw new Error('Unreadable model prices');
    const next: Record<string, StoredModelPriceOverride> = {};
    for (const { providerId, agent, modelId, ...values } of entries) {
      if (providerId === 'xd' || !getHostModelPriceCurrencies().includes(values.currency)) throw new Error('Price override unavailable');
      const target = { providerId, agent, modelId };
      const provider = resolveOverrideProvider(providerId);
      const supportsTimeOfUse = isOfficialDeepSeekDirectTarget(provider, agent, modelId);
      if (values.timeOfUse && !supportsTimeOfUse) throw new ModelPriceTimeOfUseUnsupportedError();
      const key = overrideKey(target);
      const previous = current.value.entries[key];
      const reference = modelPriceOverrideReference(target, registry, provider);
      const effective = previous && mergedQuote(previous, reference, previous.values, previous.baseReference, supportsTimeOfUse);
      const unchanged = effective
        && (['currency', 'inputPerMtok', 'outputPerMtok', 'cacheReadPerMtok', 'cacheCreatePerMtok'] as const)
          .every(field => (effective[field] ?? null) === (values[field] ?? null))
        && sameTimeOfUse(effective.timeOfUse, values.timeOfUse);
      const storedValues: ModelPriceOverrideValues = {
        currency: values.currency,
        inputPerMtok: values.inputPerMtok,
        outputPerMtok: values.outputPerMtok,
        ...(values.cacheReadPerMtok !== undefined ? { cacheReadPerMtok: values.cacheReadPerMtok } : {}),
        ...(values.cacheCreatePerMtok !== undefined ? { cacheCreatePerMtok: values.cacheCreatePerMtok } : {}),
        ...(values.timeOfUse ? { timeOfUse: normalizeTimeOfUse(values.timeOfUse) } : {}),
      };
      next[key] = unchanged ? (rawOverrides.entries?.[key] ?? previous) : { ...target,
        values: storedValues, baseReference: comparable(reference), updatedAt: new Date().toISOString() };
    }
    return entries.length ? { set: { version: STORE_VERSION, entries: next } } : { clear: ['entries', 'version'] };
  }, options);
}

export function stageProviderModelPriceOverridesClear(providerId: string): () => boolean {
  const entries = readEntries();
  const removed = Object.fromEntries(
    Object.entries(entries).filter(([, record]) => record.providerId === providerId),
  );
  if (Object.keys(removed).length === 0) return () => true;
  store.writePatch({
    entries: Object.fromEntries(
      Object.entries(entries).filter(([, record]) => record.providerId !== providerId),
    ),
  });
  return () => {
    try {
      store.writePatch({ entries: { ...readEntries(), ...removed } });
      return true;
    } catch {
      return false;
    }
  };
}

export type ModelPriceOverridesSnapshot = Readonly<Record<string, StoredModelPriceOverride>>;

export function readModelPriceOverridesSnapshot(): ModelPriceOverridesSnapshot {
  return readEntries();
}

export function mergeStoredModelPriceOverride(
  target: ModelPriceOverrideTarget,
  reference: ModelPriceQuote | undefined,
  entries: ModelPriceOverridesSnapshot = readEntries(),
): ModelPriceQuote | undefined {
  const record = entries[overrideKey(target)];
  if (!record) return undefined;
  return mergedQuote(record, reference, record.values, record.baseReference);
}

export function applyModelPriceOverrides(
  pricing: ModelPricingCatalog,
  registry: ModelRegistry | null | undefined,
  options: { at?: string | Date; entries?: ModelPriceOverridesSnapshot; providers?: readonly Provider[] } = {},
): ModelPricingCatalog {
  const next: ModelPricingCatalog = Object.fromEntries(
    Object.entries(pricing).map(([providerId, quotes]) => [
      providerId,
      { ...quotes },
    ]),
  );
  for (const record of Object.values(options.entries ?? readEntries())) {
    if (record.providerId === 'xd') continue;
    const key = modelPricingKey(record.modelId, record.agent);
    const reference = pricing[record.providerId]?.[key] ?? providerReferencePriceQuote(
      record.providerId, record.modelId, registry, { agent: record.agent, at: options.at },
    );
    const provider = resolveOverrideProvider(record.providerId, undefined, options.providers);
    const supportsTimeOfUse = isOfficialDeepSeekDirectTarget(provider, record.agent, record.modelId);
    const quote = mergedQuote(record, reference, record.values, record.baseReference, supportsTimeOfUse);
    if (!quote) continue;
    (next[record.providerId] ??= {})[key] = quote;
  }
  return next;
}

export const __testing = {
  normalize,
  overrideKey,
  sparseValues,
  sameComparable,
  comparable,
  mergedQuote,
};

export const modelPriceOverridePortableSettings = portableOverrideSettings(store);
