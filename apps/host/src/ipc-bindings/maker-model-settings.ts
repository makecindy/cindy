import { canWriteReasoningOverride, isReasoningOverride } from '../../../desktop/src/shared/modelReasoningOverride.js';
import type { AgentKind, Catalog, ProviderView } from '@cindy/model-providers';
import {
  isOrganizationManagedProvider,
  remoteProviderDisableKey,
  storedCustomProviderId,
} from '@cindy/model-providers';
import {
  isProviderConnectionIcon,
  isProviderConnectionImage,
  type ConnectionArtwork,
} from '@cindy/model-providers/branding';
import type { ModelImageInputView } from '../../../desktop/src/shared/modelImageInputOverride.js';
import type {
  ModelPriceOverrideDesiredQuote,
  ModelPriceOverrideTarget,
  ModelPriceOverrideValues,
  ModelPriceOverrideView,
} from '../../../desktop/src/shared/modelPriceOverride.js';
import type { ModelPriceQuote } from '../../../desktop/src/shared/regionalMoney.js';
import { isProviderShareAgentDeviceId } from '../../../desktop/src/shared/providerShare.js';
import { supportsRemoteProviderInvocation } from '../../../desktop/src/shared/piGoogleAiUltra.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { pluginEngineKeyFromProviderId } from '../../../desktop/src/shared/pluginEngines.js';
import {
  SUBAGENT_MODEL_SETTINGS_DEFAULTS,
  codexSpawnConfigChanged,
  isValidSubagentModelIdInput,
  normalizeSubagentModelId,
  reconcileSubagentModelSettingsPatch,
  type SubagentModelSettings,
  type SubagentModelSettingsPatch,
  type SubagentModelSettingsState,
  type SubagentModelSettingsWriteResult,
} from '../../../desktop/src/shared/subagentModelSettings.js';
import {
  activeOwnerScopeKey,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import {
  getActiveCatalog,
  setLocalCatalogOverrides,
} from '../../../desktop/src/main/maker-host/active-catalog.js';
import {
  getCustomProvider,
  renameCustomProvider,
} from '../../../desktop/src/main/maker-host/custom-provider-store.js';
import {
  readModelCatalogOverrides,
  readModelImageInputOverride,
  writeModelImageInputOverride,
  writeModelReasoningOverride,
} from '../../../desktop/src/main/maker-host/model-catalog-override-store.js';
import {
  clearProviderDisableOverrides,
  setModelsDisabled,
  setProviderDisabled,
  setProviderHidden,
} from '../../../desktop/src/main/maker-host/model-disable-store.js';
import {
  createModelDisableAvailabilityGate,
  type ModelDisableWriteKind,
} from '../../../desktop/src/main/maker-ipc/modelDisableAvailabilityCore.js';
import { syncModelVisibilityMirrorForOwner } from '../../../desktop/src/main/maker-host/model-visibility-mirror.js';
import { setProviderOrder } from '../../../desktop/src/main/maker-host/provider-order-store.js';
import {
  readProviderConnectionIcons,
  setProviderConnectionIcon,
  setProviderPresentation,
} from '../../../desktop/src/main/maker-host/provider-presentation-store.js';
import { setProviderRunLocation } from '../../../desktop/src/main/maker-host/provider-run-location-store.js';
import {
  getSubagentModelSettingsStore,
  readSubagentModelSettings,
  readSubagentModelSettingsState,
  resetSubagentModelSettings,
  writeSubagentModelSettingsPatch,
} from '../../../desktop/src/main/maker-host/subagent-model-settings-store.js';
import { currentLedgerCurrency } from '../../../desktop/src/main/usage/ledgerCurrency.js';
import {
  clearModelPriceOverride,
  readModelPriceOverrideView,
  setModelPriceOverride,
} from '../../../desktop/src/main/usage/modelPriceOverrideStore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';
import { createProviderSettingsQueues, type ProviderSettingsQueues } from './provider-custom.js';

const log = createLogger('host-ipc-model-settings');

const MAX_DISABLE_ID_LENGTH = 256;
const MAX_DISABLE_MODEL_IDS = 512;
const MAX_PROVIDER_ORDER_ITEMS = 512;
const VALID_AGENTS = new Set<string>(['claude-code', 'codex', 'pi']);
const ACTIVE_SUBAGENT_KEYS = new Set<keyof SubagentModelSettings>([
  'claudeCode',
  'claudeCodeProviderId',
  'codexSmartSubagentRouting',
]);

export interface MakerModelSettingsDeps {
  assertWritable(): void;
  isProfileHeld(): boolean;
  getSelectableCatalog(): Catalog;
  listProviderViews(): Promise<ProviderView[]>;
  providerSettingsQueues?: ProviderSettingsQueues;
  listProviderIds(): string[];
  listRemoteProviders?(deviceId: string): Promise<ProviderView[]>;
  listRemotePluginEngines?(deviceId: string): Promise<Array<{ providerId: string }>>;
  withAvailabilityPolicyMutation<T>(providerId: string, run: () => Promise<T>): Promise<T>;
  setRemoteProviderInvocationEnabled(providerId: string, enabled: boolean): Promise<void>;
  refreshCustomProviders(): Promise<void>;
  refreshContextSettings(targets: readonly ModelPriceOverrideTarget[]): Promise<void>;
  hasCodexRuntime(): boolean;
  applyCodexSpawnConfigChangeWithRestart?<T extends object>(
    persist: () => Promise<T>,
    stillValid: () => boolean,
  ): Promise<T & { codexRestartDeferred: boolean }>;
  broadcastProviderChanged(): void;
  broadcastReferenceModelPricingChanged(): void;
}

const OK_TRUE_FIELDS = {
  ok: 'required',
} as const satisfies ResultFields<{ ok: true }>;

const REMOTE_ACCESS_RESULT_FIELDS = {
  ok: 'required',
  enabled: 'required',
} as const satisfies ResultFields<{ ok: true; enabled: boolean }>;

const IMAGE_INPUT_VIEW_FIELDS = {
  value: 'required',
  mixed: 'required',
} as const satisfies ResultFields<ModelImageInputView>;

const MODEL_TARGET_FIELDS = {
  providerId: 'required',
  agent: 'required',
  modelId: 'required',
} as const satisfies ResultFields<ModelPriceOverrideTarget>;

const PRICE_BAND_FIELDS = {
  minInputTokens: 'required',
  maxInputTokens: 'optional',
  inputPerMtok: 'optional',
  outputPerMtok: 'optional',
  cacheReadPerMtok: 'optional',
  cacheCreatePerMtok: 'optional',
  cacheCreate1hPerMtok: 'optional',
} as const satisfies ResultFields<NonNullable<ModelPriceQuote['inputTokenPriceBands']>[number]>;

const PRIORITY_PRICE_FIELDS = {
  inputPerMtok: 'optional',
  outputPerMtok: 'optional',
  cacheReadPerMtok: 'optional',
  cacheCreatePerMtok: 'optional',
  cacheCreate1hPerMtok: 'optional',
  inputTokenPriceBands: 'optional',
} as const satisfies ResultFields<NonNullable<ModelPriceQuote['priority']>>;

const MODEL_PRICE_TIME_OF_USE_TARIFF_FIELDS = {
  inputPerMtok: 'required',
  outputPerMtok: 'required',
  cacheReadPerMtok: 'optional',
  cacheCreatePerMtok: 'optional',
  cacheCreate1hPerMtok: 'optional',
} as const satisfies ResultFields<NonNullable<ModelPriceQuote['timeOfUse']>['offPeak']>;

const MODEL_PRICE_TIME_OF_USE_FIELDS = {
  schedule: 'required',
  offPeak: 'required',
} as const satisfies ResultFields<NonNullable<ModelPriceQuote['timeOfUse']>>;

const MODEL_PRICE_OVERRIDE_TIME_OF_USE_OFF_PEAK_FIELDS = {
  inputPerMtok: 'required',
  outputPerMtok: 'required',
  cacheReadPerMtok: 'optional',
  cacheCreatePerMtok: 'optional',
} as const satisfies ResultFields<NonNullable<ModelPriceOverrideValues['timeOfUse']>['offPeak']>;

const MODEL_PRICE_OVERRIDE_TIME_OF_USE_FIELDS = {
  schedule: 'required',
  offPeak: 'required',
} as const satisfies ResultFields<NonNullable<ModelPriceOverrideValues['timeOfUse']>>;

const MODEL_PRICE_QUOTE_V1_FIELDS = {
  providerId: 'required',
  modelId: 'required',
  currency: 'required',
  source: 'required',
  approximate: 'required',
  inputPerMtok: 'required',
  outputPerMtok: 'required',
  cacheReadPerMtok: 'optional',
  cacheCreatePerMtok: 'optional',
  cacheCreate1hPerMtok: 'optional',
  priority: 'optional',
  inputTokenPriceBands: 'optional',
  costDiscount: 'optional',
  currencyInferred: 'optional',
} as const satisfies ResultFields<Omit<ModelPriceQuote, 'timeOfUse'>>;

const MODEL_PRICE_QUOTE_FIELDS = {
  ...MODEL_PRICE_QUOTE_V1_FIELDS,
  timeOfUse: 'optional',
} as const satisfies ResultFields<ModelPriceQuote>;

const MODEL_PRICE_OVERRIDE_VALUES_V1_FIELDS = {
  currency: 'optional',
  inputPerMtok: 'optional',
  outputPerMtok: 'optional',
  cacheReadPerMtok: 'optional',
  cacheCreatePerMtok: 'optional',
} as const satisfies ResultFields<Omit<ModelPriceOverrideValues, 'timeOfUse'>>;

const MODEL_PRICE_OVERRIDE_VALUES_FIELDS = {
  ...MODEL_PRICE_OVERRIDE_VALUES_V1_FIELDS,
  timeOfUse: 'optional',
} as const satisfies ResultFields<ModelPriceOverrideValues>;

const MODEL_PRICE_OVERRIDE_VIEW_V1_FIELDS = {
  target: 'required',
  editable: 'required',
  reference: 'required',
  effective: 'required',
  override: 'required',
  conflict: 'required',
  registryUpdatedAt: 'required',
  allowedCurrencies: 'required',
} as const satisfies ResultFields<Omit<ModelPriceOverrideView, 'timeOfUseSchedule'>>;

const MODEL_PRICE_OVERRIDE_VIEW_FIELDS = {
  ...MODEL_PRICE_OVERRIDE_VIEW_V1_FIELDS,
  timeOfUseSchedule: 'optional',
} as const satisfies ResultFields<ModelPriceOverrideView>;

const PRICE_OVERRIDE_V1_TABLES = {
  result: MODEL_PRICE_OVERRIDE_VIEW_V1_FIELDS,
  'result.target': MODEL_TARGET_FIELDS,
  'result.reference': MODEL_PRICE_QUOTE_V1_FIELDS,
  'result.reference.priority': PRIORITY_PRICE_FIELDS,
  'result.reference.priority.inputTokenPriceBands[]': PRICE_BAND_FIELDS,
  'result.reference.inputTokenPriceBands[]': PRICE_BAND_FIELDS,
  'result.effective': MODEL_PRICE_QUOTE_V1_FIELDS,
  'result.effective.priority': PRIORITY_PRICE_FIELDS,
  'result.effective.priority.inputTokenPriceBands[]': PRICE_BAND_FIELDS,
  'result.effective.inputTokenPriceBands[]': PRICE_BAND_FIELDS,
  'result.override': MODEL_PRICE_OVERRIDE_VALUES_V1_FIELDS,
} as const;

const PRICE_OVERRIDE_TABLES = {
  result: MODEL_PRICE_OVERRIDE_VIEW_FIELDS,
  'result.target': MODEL_TARGET_FIELDS,
  'result.reference': MODEL_PRICE_QUOTE_FIELDS,
  'result.reference.priority': PRIORITY_PRICE_FIELDS,
  'result.reference.priority.inputTokenPriceBands[]': PRICE_BAND_FIELDS,
  'result.reference.inputTokenPriceBands[]': PRICE_BAND_FIELDS,
  'result.reference.timeOfUse': MODEL_PRICE_TIME_OF_USE_FIELDS,
  'result.reference.timeOfUse.offPeak': MODEL_PRICE_TIME_OF_USE_TARIFF_FIELDS,
  'result.effective': MODEL_PRICE_QUOTE_FIELDS,
  'result.effective.priority': PRIORITY_PRICE_FIELDS,
  'result.effective.priority.inputTokenPriceBands[]': PRICE_BAND_FIELDS,
  'result.effective.inputTokenPriceBands[]': PRICE_BAND_FIELDS,
  'result.effective.timeOfUse': MODEL_PRICE_TIME_OF_USE_FIELDS,
  'result.effective.timeOfUse.offPeak': MODEL_PRICE_TIME_OF_USE_TARIFF_FIELDS,
  'result.override': MODEL_PRICE_OVERRIDE_VALUES_FIELDS,
  'result.override.timeOfUse': MODEL_PRICE_OVERRIDE_TIME_OF_USE_FIELDS,
  'result.override.timeOfUse.offPeak': MODEL_PRICE_OVERRIDE_TIME_OF_USE_OFF_PEAK_FIELDS,
} as const;

const SUBAGENT_DEFAULTS_FIELDS = {
  claudeCode: 'required',
  claudeCodeProviderId: 'required',
  codexSmartSubagentRouting: 'required',
} as const satisfies ResultFields<SubagentModelSettings>;

const SUBAGENT_STATE_FIELDS = {
  claudeCode: 'required',
  claudeCodeProviderId: 'required',
  codexSmartSubagentRouting: 'required',
  isCustomized: 'required',
  customizedKeys: 'required',
  defaults: 'required',
} as const satisfies ResultFields<SubagentModelSettingsState>;

const SUBAGENT_WRITE_RESULT_FIELDS = {
  claudeCode: 'required',
  claudeCodeProviderId: 'required',
  codexSmartSubagentRouting: 'required',
  isCustomized: 'required',
  customizedKeys: 'required',
  defaults: 'required',
  codexRestartDeferred: 'required',
} as const satisfies ResultFields<SubagentModelSettingsWriteResult>;

export const MAKER_MODEL_SETTINGS_RESULT_FIELDS: HostIpcResultFields = {
  'maker:model-disable:set': {
    result: OK_TRUE_FIELDS,
  },
  'maker:model-image-input:get': {
    result: IMAGE_INPUT_VIEW_FIELDS,
  },
  'maker:model-image-input:set': {
    result: IMAGE_INPUT_VIEW_FIELDS,
  },
  'maker:model-reasoning:set': { result: OK_TRUE_FIELDS },
  'maker:model-reasoning:set:v2': { result: OK_TRUE_FIELDS },
  'maker:model-price-override:get': PRICE_OVERRIDE_V1_TABLES,
  'maker:model-price-override:get:v2': PRICE_OVERRIDE_TABLES,
  'maker:model-price-override:reset': PRICE_OVERRIDE_V1_TABLES,
  'maker:model-price-override:reset:v2': PRICE_OVERRIDE_TABLES,
  'maker:model-price-override:set': PRICE_OVERRIDE_V1_TABLES,
  'maker:model-price-override:set:v2': PRICE_OVERRIDE_TABLES,
  'maker:provider:order:set': {
    result: OK_TRUE_FIELDS,
  },
  'maker:provider:remote-access:set': {
    result: REMOTE_ACCESS_RESULT_FIELDS,
  },
  'maker:provider:run-location:set': {
    result: OK_TRUE_FIELDS,
  },
  'maker:subagent-model-settings:get': {
    result: SUBAGENT_STATE_FIELDS,
    'result.defaults': SUBAGENT_DEFAULTS_FIELDS,
  },
  'maker:subagent-model-settings:reset': {
    result: SUBAGENT_WRITE_RESULT_FIELDS,
    'result.defaults': SUBAGENT_DEFAULTS_FIELDS,
  },
  'maker:subagent-model-settings:set': {
    result: SUBAGENT_WRITE_RESULT_FIELDS,
    'result.defaults': SUBAGENT_DEFAULTS_FIELDS,
  },
};

function parseModelTarget(value: unknown): ModelPriceOverrideTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throwIpcError('INVALID_PARAMS', 'price override target must be an object');
  }
  const target = value as Record<string, unknown>;
  if (
    typeof target.providerId !== 'string'
    || target.providerId.length === 0
    || target.providerId.length > MAX_DISABLE_ID_LENGTH
    || !VALID_AGENTS.has(String(target.agent))
    || typeof target.modelId !== 'string'
    || target.modelId.length === 0
    || target.modelId.length > MAX_DISABLE_ID_LENGTH
  ) {
    throwIpcError('INVALID_PARAMS', 'invalid price override target');
  }
  return {
    providerId: target.providerId,
    agent: target.agent as AgentKind,
    modelId: target.modelId,
  };
}

function parseImageInputTargets(input: unknown): ModelPriceOverrideTarget[] {
  const target = parseModelTarget(input);
  const related = (input as { relatedTargets?: unknown }).relatedTargets;
  if (related === undefined) return [target];
  if (!Array.isArray(related) || related.length > 2) {
    throwIpcError('INVALID_PARAMS', 'invalid related context targets');
  }
  const targets = [target, ...related.map(parseModelTarget)];
  if (
    targets.some((item) => item.providerId !== target.providerId)
    || new Set(targets.map((item) => item.agent)).size !== targets.length
  ) {
    throwIpcError('INVALID_PARAMS', 'context targets must name distinct harnesses of one provider');
  }
  return targets;
}

function stripTimeOfUseFromQuote(quote: ModelPriceQuote | null): ModelPriceQuote | null {
  if (!quote || quote.timeOfUse === undefined) return quote;
  const { timeOfUse: _ignored, ...rest } = quote;
  return rest;
}

function stripTimeOfUseFromOverride(
  override: ModelPriceOverrideValues | null,
): ModelPriceOverrideValues | null {
  if (!override || override.timeOfUse === undefined) return override;
  const { timeOfUse: _ignored, ...rest } = override;
  return rest;
}

function stripTimeOfUseFromPriceView(view: ModelPriceOverrideView): ModelPriceOverrideView {
  const { timeOfUseSchedule: _ignored, ...rest } = view;
  return {
    ...rest,
    reference: stripTimeOfUseFromQuote(rest.reference),
    effective: stripTimeOfUseFromQuote(rest.effective),
    override: stripTimeOfUseFromOverride(rest.override),
  };
}

function parseDesiredPrice(value: unknown, allowTimeOfUse: boolean): ModelPriceOverrideDesiredQuote {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throwIpcError('INVALID_PARAMS', 'price override quote must be an object');
  }
  const quote = value as Record<string, unknown>;
  const validNumber = (candidate: unknown): candidate is number =>
    typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 0;
  const validNullableNumber = (candidate: unknown): boolean =>
    candidate === undefined || candidate === null || validNumber(candidate);
  if (
    (quote.currency !== 'USD' && quote.currency !== 'CNY')
    || !validNumber(quote.inputPerMtok)
    || !validNumber(quote.outputPerMtok)
    || !validNullableNumber(quote.cacheReadPerMtok)
    || !validNullableNumber(quote.cacheCreatePerMtok)
  ) {
    throwIpcError('INVALID_PARAMS', 'invalid price override quote');
  }
  let timeOfUse: ModelPriceOverrideDesiredQuote['timeOfUse'];
  if (!allowTimeOfUse && quote.timeOfUse !== undefined) {
    throwIpcError('INVALID_PARAMS', 'time-of-use price override requires v2 channel');
  }
  if (quote.timeOfUse === null) {
    timeOfUse = null;
  } else if (quote.timeOfUse !== undefined) {
    if (!quote.timeOfUse || typeof quote.timeOfUse !== 'object' || Array.isArray(quote.timeOfUse)) {
      throwIpcError('INVALID_PARAMS', 'invalid time-of-use price override');
    }
    const rawTimeOfUse = quote.timeOfUse as Record<string, unknown>;
    const rawOffPeak = rawTimeOfUse.offPeak;
    if (
      rawTimeOfUse.schedule !== 'deepseek-official'
      || !rawOffPeak
      || typeof rawOffPeak !== 'object'
      || Array.isArray(rawOffPeak)
    ) {
      throwIpcError('INVALID_PARAMS', 'invalid time-of-use price override');
    }
    const offPeak = rawOffPeak as Record<string, unknown>;
    if (
      !validNumber(offPeak.inputPerMtok)
      || !validNumber(offPeak.outputPerMtok)
      || !validNullableNumber(offPeak.cacheReadPerMtok)
      || !validNullableNumber(offPeak.cacheCreatePerMtok)
    ) {
      throwIpcError('INVALID_PARAMS', 'invalid time-of-use price override');
    }
    timeOfUse = {
      schedule: 'deepseek-official',
      offPeak: {
        inputPerMtok: offPeak.inputPerMtok,
        outputPerMtok: offPeak.outputPerMtok,
        ...(offPeak.cacheReadPerMtok === null || validNumber(offPeak.cacheReadPerMtok)
          ? { cacheReadPerMtok: offPeak.cacheReadPerMtok }
          : {}),
        ...(offPeak.cacheCreatePerMtok === null || validNumber(offPeak.cacheCreatePerMtok)
          ? { cacheCreatePerMtok: offPeak.cacheCreatePerMtok }
          : {}),
      },
    };
  }
  return {
    currency: quote.currency,
    inputPerMtok: quote.inputPerMtok,
    outputPerMtok: quote.outputPerMtok,
    ...(quote.cacheReadPerMtok === null || validNumber(quote.cacheReadPerMtok)
      ? { cacheReadPerMtok: quote.cacheReadPerMtok }
      : {}),
    ...(quote.cacheCreatePerMtok === null || validNumber(quote.cacheCreatePerMtok)
      ? { cacheCreatePerMtok: quote.cacheCreatePerMtok }
      : {}),
    ...(timeOfUse !== undefined ? { timeOfUse } : {}),
  };
}

function parseSubagentModelSettingsPatch(raw: unknown): SubagentModelSettingsPatch {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throwIpcError('INVALID_PARAMS', 'subagent model settings patch required (object)');
  }
  const input = raw as Record<string, unknown>;
  const patch: SubagentModelSettingsPatch = {};
  for (const key of ['claudeCode', 'claudeCodeProviderId'] as const) {
    if (!(key in input) || input[key] === undefined) continue;
    const value = input[key];
    if (!isValidSubagentModelIdInput(value)) {
      throwIpcError('INVALID_PARAMS', `subagent model ${key} must be a valid string or null`);
    }
    patch[key] = normalizeSubagentModelId(value);
  }
  if ('codexSmartSubagentRouting' in input && input.codexSmartSubagentRouting !== undefined) {
    if (typeof input.codexSmartSubagentRouting !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'subagent codexSmartSubagentRouting must be boolean');
    }
    patch.codexSmartSubagentRouting = input.codexSmartSubagentRouting;
  }
  return patch;
}

function assertRequestedOwner(
  dataOwnerId: unknown,
  ownerGeneration: unknown,
  message = 'active account changed; rejecting stale settings mutation',
): { dataOwnerId: string | null; ownerGeneration: number } {
  if (
    (dataOwnerId !== null && typeof dataOwnerId !== 'string')
    || typeof ownerGeneration !== 'number'
    || !Number.isSafeInteger(ownerGeneration)
    || ownerGeneration < 0
  ) {
    throwIpcError('INVALID_PARAMS', 'mutation requires a valid owner stamp');
  }
  const active = getActiveDataOwnerPushStamp();
  if (
    isAppSessionBoundaryPending()
    || active.dataOwnerId !== dataOwnerId
    || active.ownerGeneration !== ownerGeneration
  ) {
    throwIpcError('PRECONDITION_FAILED', message);
  }
  return { dataOwnerId, ownerGeneration };
}

function subagentSettingsWire(passive: boolean): SubagentModelSettingsState {
  if (passive) {
    const store = getSubagentModelSettingsStore();
    store.invalidateIfChanged();
    const state = store.readState();
    const customizedKeys = state.customizedKeys.filter((key) => {
      if (!ACTIVE_SUBAGENT_KEYS.has(key as keyof SubagentModelSettings)) return false;
      if (key === 'claudeCodeProviderId' && state.value.claudeCode === null) return false;
      return true;
    });
    return {
      ...state.value,
      isCustomized: customizedKeys.length > 0,
      customizedKeys,
      defaults: state.defaults,
    };
  }
  const state = readSubagentModelSettingsState();
  return {
    ...state.value,
    isCustomized: state.isCustomized,
    customizedKeys: state.customizedKeys,
    defaults: state.defaults,
  };
}

export function makerModelSettingsIpcBindings(
  deps: MakerModelSettingsDeps,
): Record<string, HostIpcBinding> {
  const { enqueueDisableWrite } = deps.providerSettingsQueues ?? createProviderSettingsQueues();
  const modelDisableAvailabilityGate = createModelDisableAvailabilityGate();

  let priceMutationTail: Promise<unknown> = Promise.resolve();
  const enqueuePriceMutation = <T>(run: () => T | Promise<T>): Promise<T> => {
    const result = priceMutationTail.catch(() => undefined).then(run);
    priceMutationTail = result.then(() => undefined, () => undefined);
    return result;
  };

  let subagentMutationTail: Promise<unknown> = Promise.resolve();
  const enqueueSubagentWrite = <T>(run: () => T | Promise<T>): Promise<T> => {
    const result = subagentMutationTail.catch(() => undefined).then(run);
    subagentMutationTail = result.then(() => undefined, () => undefined);
    return result;
  };

  const captureOwnerScope = () => activeOwnerScopeKey();

  const assertSameOwner = (ownerScope: string, message: string): void => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerScope) {
      throwIpcError('PRECONDITION_FAILED', message);
    }
  };

  const assertCanWrite = (ownerScope: string, message: string): void => {
    deps.assertWritable();
    assertSameOwner(ownerScope, message);
  };

  const isOrgManagedProviderId = (providerId: string): boolean => {
    const provider = deps.getSelectableCatalog().providers.find((candidate) => candidate.id === providerId)
      ?? getActiveCatalog().providers.find((candidate) => candidate.id === providerId);
    return Boolean(provider && isOrganizationManagedProvider(provider));
  };

  const displayPricingProvider = (providerId: string) =>
    deps.getSelectableCatalog().providers.find((candidate) => candidate.id === providerId)
      ?? getActiveCatalog().providers.find((candidate) => candidate.id === providerId);

  const readPriceView = (target: ModelPriceOverrideTarget): ModelPriceOverrideView =>
    readModelPriceOverrideView(
      target,
      getActiveCatalog().modelRegistry,
      displayPricingProvider(target.providerId),
    );

  const readImageInputTargets = (targets: ModelPriceOverrideTarget[]): ModelImageInputView => {
    const values = targets.map((target) => readModelImageInputOverride(target));
    return { value: values[0]!, mixed: values.some((item) => item !== values[0]) };
  };

  const requirePriceTargetModel = async (target: ModelPriceOverrideTarget): Promise<ProviderView> => {
    const provider = (await deps.listProviderViews()).find(
      (candidate) => candidate.id === target.providerId,
    );
    const known = provider?.models[target.agent]?.some((model) => model.id === target.modelId);
    if (!provider || !known) {
      throwIpcError('INVALID_PARAMS', 'price override target is not in the active catalog');
    }
    return provider;
  };

  const applySubagentMutation = async (
    needsCodexRestart: boolean,
    ownerScope: string,
    persistSync: () => SubagentModelSettingsState,
  ): Promise<SubagentModelSettingsWriteResult> => {
    if (!needsCodexRestart || !deps.applyCodexSpawnConfigChangeWithRestart) {
      assertCanWrite(ownerScope, 'active account changed before writing subagent settings');
      return { ...persistSync(), codexRestartDeferred: false };
    }
    const stillValid = (): boolean =>
      !deps.isProfileHeld() && !isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerScope;
    return deps.applyCodexSpawnConfigChangeWithRestart(async () => {
      assertCanWrite(ownerScope, 'app session changed during codex restart; write dropped');
      return persistSync();
    }, stillValid);
  };

  const setReasoningBinding = async (args: readonly unknown[]): Promise<{ ok: true }> => {
    const [input, value, ownerInput] = args;
    const stamp = ownerInput as { dataOwnerId?: unknown; ownerGeneration?: unknown } | null;
    const reason = 'active account changed while setting reasoning';
    const requested = assertRequestedOwner(stamp?.dataOwnerId, stamp?.ownerGeneration, reason);
    const targets = parseImageInputTargets(input);
    if (value !== null && !isReasoningOverride(value)) throwIpcError('INVALID_PARAMS', 'Invalid reasoning levels');
    const scope = captureOwnerScope();
    const assertWritable = () => {
      assertCanWrite(scope, reason);
      assertRequestedOwner(requested.dataOwnerId, requested.ownerGeneration, reason);
      if (isOrgManagedProviderId(targets[0]!.providerId)) {
        throwIpcError('PERMISSION_DENIED', 'Model capabilities are managed by your organization');
      }
    };
    return enqueuePriceMutation(async () => {
      assertWritable();
      const provider = await requirePriceTargetModel(targets[0]!);
      assertWritable();
      if (!targets.every(target => canWriteReasoningOverride(provider, target, value))) {
        throwIpcError('INVALID_PARAMS', 'Reasoning override unavailable for this model');
      }
      await writeModelReasoningOverride(targets, value, async () => {
        assertSameOwner(scope, reason);
        setLocalCatalogOverrides(readModelCatalogOverrides());
        const piTargets = targets.filter(target => target.agent === 'pi');
        if (piTargets.length) await deps.refreshContextSettings(piTargets);
      }, { assertWritable });
      assertSameOwner(scope, reason);
      deps.broadcastProviderChanged();
      return { ok: true };
    });
  };

  return {
    'maker:model-disable:set': async ([input]) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throwIpcError('INVALID_PARAMS', 'invalid input');
      }
      const i = input as Record<string, unknown>;
      if (
        typeof i.providerId !== 'string'
        || i.providerId.length === 0
        || i.providerId.length > MAX_DISABLE_ID_LENGTH
      ) {
        throwIpcError('INVALID_PARAMS', 'providerId required');
      }
      if (
        i.kind !== 'model'
        && i.kind !== 'provider'
        && i.kind !== 'provider-hidden'
        && i.kind !== 'reset'
      ) {
        throwIpcError('INVALID_PARAMS', 'kind must be "model", "provider", "provider-hidden" or "reset"');
      }
      if (
        i.remoteDeviceId !== undefined
        && (
          (i.kind !== 'provider' && i.kind !== 'provider-hidden')
          || typeof i.remoteDeviceId !== 'string'
          || !i.remoteDeviceId
          || i.remoteDeviceId.length > MAX_DISABLE_ID_LENGTH
          || isProviderShareAgentDeviceId(i.remoteDeviceId)
        )
      ) {
        throwIpcError('INVALID_PARAMS', 'invalid remote provider disable target');
      }
      const disableKey = typeof i.remoteDeviceId === 'string'
        ? remoteProviderDisableKey(i.remoteDeviceId, i.providerId)
        : i.providerId;
      if (i.kind === 'provider-hidden') {
        if (typeof i.hidden !== 'boolean') throwIpcError('INVALID_PARAMS', 'hidden required');
      } else if (i.kind !== 'reset' && typeof i.disabled !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'disabled required');
      }
      if (
        i.kind === 'model'
        && (
          !Array.isArray(i.modelIds)
          || i.modelIds.length === 0
          || i.modelIds.length > MAX_DISABLE_MODEL_IDS
          || i.modelIds.some(
            (id) => typeof id !== 'string' || id.length === 0 || id.length > MAX_DISABLE_ID_LENGTH,
          )
        )
      ) {
        throwIpcError('INVALID_PARAMS', 'modelIds must be a bounded non-empty string[]');
      }

      const ownerAtIngress = captureOwnerScope();
      if (typeof i.remoteDeviceId === 'string' && !deps.listRemoteProviders) {
        throwIpcError(
          'UNSUPPORTED_CAPABILITY',
          'Remote device provider visibility controls are not available on this Host',
        );
      }
      const requireCatalogProvider = async (providerId: string): Promise<ProviderView> => {
        const catalog = typeof i.remoteDeviceId === 'string'
          ? (await deps.listRemoteProviders?.(i.remoteDeviceId)) ?? []
          : await deps.listProviderViews();
        const provider = catalog.find((p) => p.id === providerId);
        if (!provider) throwIpcError('INVALID_PARAMS', `unknown providerId "${providerId}"`);
        return provider;
      };
      const requireCatalogProviderOrRemotePlugin = async (providerId: string): Promise<void> => {
        if (typeof i.remoteDeviceId === 'string' && pluginEngineKeyFromProviderId(providerId)) {
          const engines = (await deps.listRemotePluginEngines?.(i.remoteDeviceId)) ?? [];
          if (!engines.some((engine) => engine.providerId === providerId)) {
            throwIpcError('INVALID_PARAMS', `unknown providerId "${providerId}"`);
          }
          return;
        }
        await requireCatalogProvider(providerId);
      };
      const persist = (write: () => void): void => {
        try {
          write();
        } catch (err) {
          log.warn('model disable override persist failed', {
            providerId: i.providerId,
            kind: i.kind,
            error: err instanceof Error ? err.message : String(err),
          });
          throwIpcError('INTERNAL', 'failed to persist model disable override');
        }
      };

      const run = async (context: {
        activeModelIds: readonly string[];
        isSuperseded(): boolean;
        commitSupersede(): void;
      }): Promise<{ ok: true }> => {
        assertCanWrite(ownerAtIngress, 'active account changed before persisting model disable override');
        if (i.kind === 'reset') {
          persist(() => clearProviderDisableOverrides(i.providerId as string));
          context.commitSupersede();
          deps.broadcastProviderChanged();
          return { ok: true };
        }
        if (i.kind === 'provider-hidden') {
          if (i.hidden) await requireCatalogProviderOrRemotePlugin(i.providerId as string);
          assertCanWrite(ownerAtIngress, 'active account changed before persisting model disable override');
          persist(() => setProviderHidden(disableKey, i.hidden as boolean));
          deps.broadcastProviderChanged();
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
          assertCanWrite(ownerAtIngress, 'active account changed before persisting model disable override');
          if (context.isSuperseded()) return { ok: true };
          const targetModelIds = i.disabled ? context.activeModelIds : modelIds;
          persist(() => setModelsDisabled(i.providerId as string, targetModelIds, i.disabled as boolean));
          context.commitSupersede();
        } else {
          if (i.disabled) await requireCatalogProviderOrRemotePlugin(i.providerId as string);
          assertCanWrite(ownerAtIngress, 'active account changed before persisting model disable override');
          if (context.isSuperseded()) return { ok: true };
          persist(() => setProviderDisabled(disableKey, i.disabled as boolean));
          context.commitSupersede();
        }
        deps.broadcastProviderChanged();
        return { ok: true };
      };

      return modelDisableAvailabilityGate.run({
        request: {
          kind: i.kind as ModelDisableWriteKind,
          providerId: i.providerId as string,
          disableKey,
          ...(typeof i.disabled === 'boolean' ? { disabled: i.disabled } : {}),
          ...(Array.isArray(i.modelIds) ? { modelIds: i.modelIds as string[] } : {}),
          ...(typeof i.remoteDeviceId === 'string' ? { remoteDeviceId: i.remoteDeviceId } : {}),
        },
        enqueue: enqueueDisableWrite,
        withAvailabilityPolicyMutation: deps.withAvailabilityPolicyMutation,
        execute: run,
      });
    },

    'maker:model-image-input:get': ([input]) => {
      return readImageInputTargets(parseImageInputTargets(input));
    },

    'maker:model-reasoning:set': setReasoningBinding,
    'maker:model-reasoning:set:v2': setReasoningBinding,

    'maker:model-image-input:set': async ([input, value, ownerInput]) => {
      const ownerObj = ownerInput as { dataOwnerId?: unknown; ownerGeneration?: unknown } | null;
      const requestedOwner = assertRequestedOwner(
        ownerObj?.dataOwnerId,
        ownerObj?.ownerGeneration,
        'active account changed before setting image input',
      );
      const targets = parseImageInputTargets(input);
      if (value !== null && typeof value !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'image input must be boolean or null');
      }
      if (isOrgManagedProviderId(targets[0]!.providerId)) {
        throwIpcError('PERMISSION_DENIED', 'Model capabilities are managed by your organization');
      }
      const ownerScope = captureOwnerScope();
      return enqueuePriceMutation(async () => {
        assertCanWrite(ownerScope, 'active account changed before setting image input');
        assertRequestedOwner(
          requestedOwner.dataOwnerId,
          requestedOwner.ownerGeneration,
          'active account changed before setting image input',
        );
        if (value !== null) {
          for (const target of targets) await requirePriceTargetModel(target);
        }
        assertCanWrite(ownerScope, 'active account changed before setting image input');
        assertRequestedOwner(
          requestedOwner.dataOwnerId,
          requestedOwner.ownerGeneration,
          'active account changed before setting image input',
        );
        await writeModelImageInputOverride(
          targets,
          value as boolean | null,
          async () => {
            setLocalCatalogOverrides(readModelCatalogOverrides());
            const piTargets = targets.filter((target) => target.agent === 'pi');
            if (piTargets.length > 0) await deps.refreshContextSettings(piTargets);
          },
          { assertWritable: deps.assertWritable },
        );
        assertSameOwner(ownerScope, 'active account changed after setting image input');
        deps.broadcastProviderChanged();
        return readImageInputTargets(targets);
      });
    },

    'maker:model-price-override:get': async ([input]) => {
      const ownerScope = captureOwnerScope();
      const target = parseModelTarget(input);
      await requirePriceTargetModel(target);
      assertSameOwner(ownerScope, 'active account changed during price override read');
      return stripTimeOfUseFromPriceView(readPriceView(target));
    },

    'maker:model-price-override:get:v2': async ([input]) => {
      const ownerScope = captureOwnerScope();
      const target = parseModelTarget(input);
      await requirePriceTargetModel(target);
      assertSameOwner(ownerScope, 'active account changed during price override read');
      return readPriceView(target);
    },

    'maker:model-price-override:reset': async ([input]) => {
      const target = parseModelTarget(input);
      if (isOrgManagedProviderId(target.providerId)) {
        throwIpcError('PERMISSION_DENIED', 'Enterprise pricing is managed by your organization');
      }
      const ownerScope = captureOwnerScope();
      return enqueuePriceMutation(async () => {
        assertCanWrite(ownerScope, 'active account changed before resetting price override');
        try {
          clearModelPriceOverride(target);
        } catch (err) {
          log.warn('model price override reset failed', {
            providerId: target.providerId,
            agent: target.agent,
            modelId: target.modelId,
            error: err instanceof Error ? err.message : String(err),
          });
          throwIpcError('INTERNAL', 'failed to reset model price override');
        }
        deps.broadcastReferenceModelPricingChanged();
        return stripTimeOfUseFromPriceView(readPriceView(target));
      });
    },

    'maker:model-price-override:reset:v2': async ([input]) => {
      const target = parseModelTarget(input);
      if (isOrgManagedProviderId(target.providerId)) {
        throwIpcError('PERMISSION_DENIED', 'Enterprise pricing is managed by your organization');
      }
      const ownerScope = captureOwnerScope();
      return enqueuePriceMutation(async () => {
        assertCanWrite(ownerScope, 'active account changed before resetting price override');
        try {
          clearModelPriceOverride(target);
        } catch (err) {
          log.warn('model price override reset failed', {
            providerId: target.providerId,
            agent: target.agent,
            modelId: target.modelId,
            error: err instanceof Error ? err.message : String(err),
          });
          throwIpcError('INTERNAL', 'failed to reset model price override');
        }
        deps.broadcastReferenceModelPricingChanged();
        return readPriceView(target);
      });
    },

    'maker:model-price-override:set': async ([targetInput, quoteInput]) => {
      const target = parseModelTarget(targetInput);
      const desired = parseDesiredPrice(quoteInput, false);
      if (target.providerId === 'xd') {
        throwIpcError('INVALID_PARAMS', 'Cindy AI Gateway pricing is server-controlled');
      }
      if (isOrgManagedProviderId(target.providerId)) {
        throwIpcError('PERMISSION_DENIED', 'Enterprise pricing is managed by your organization');
      }
      if (desired.currency === 'CNY' && currentLedgerCurrency() === 'USD') {
        throwIpcError('INVALID_PARAMS', 'CNY price overrides cannot project into a USD ledger');
      }
      const ownerScope = captureOwnerScope();
      return enqueuePriceMutation(async () => {
        assertCanWrite(ownerScope, 'active account changed before persisting price override');
        await requirePriceTargetModel(target);
        assertCanWrite(ownerScope, 'active account changed before persisting price override');
        try {
          const existing = readPriceView(target);
          const existingCurrency =
            existing.override?.currency ?? existing.effective?.currency ?? existing.reference?.currency;
          const preservedTimeOfUse =
            existing.timeOfUseSchedule && existing.override?.timeOfUse && existingCurrency === desired.currency
              ? existing.override.timeOfUse
              : undefined;
          setModelPriceOverride(
            target,
            preservedTimeOfUse ? { ...desired, timeOfUse: preservedTimeOfUse } : desired,
            getActiveCatalog().modelRegistry,
            displayPricingProvider(target.providerId),
          );
        } catch (err) {
          if (err instanceof Error && err.name === 'ModelPriceTimeOfUseUnsupportedError') {
            throwIpcError('INVALID_PARAMS', err.message);
          }
          log.warn('model price override persist failed', {
            providerId: target.providerId,
            agent: target.agent,
            modelId: target.modelId,
            error: err instanceof Error ? err.message : String(err),
          });
          throwIpcError('INTERNAL', 'failed to persist model price override');
        }
        deps.broadcastReferenceModelPricingChanged();
        return stripTimeOfUseFromPriceView(readPriceView(target));
      });
    },

    'maker:model-price-override:set:v2': async ([targetInput, quoteInput]) => {
      const target = parseModelTarget(targetInput);
      const desired = parseDesiredPrice(quoteInput, true);
      if (target.providerId === 'xd') {
        throwIpcError('INVALID_PARAMS', 'Cindy AI Gateway pricing is server-controlled');
      }
      if (isOrgManagedProviderId(target.providerId)) {
        throwIpcError('PERMISSION_DENIED', 'Enterprise pricing is managed by your organization');
      }
      if (desired.currency === 'CNY' && currentLedgerCurrency() === 'USD') {
        throwIpcError('INVALID_PARAMS', 'CNY price overrides cannot project into a USD ledger');
      }
      const ownerScope = captureOwnerScope();
      return enqueuePriceMutation(async () => {
        assertCanWrite(ownerScope, 'active account changed before persisting price override');
        await requirePriceTargetModel(target);
        assertCanWrite(ownerScope, 'active account changed before persisting price override');
        try {
          setModelPriceOverride(
            target,
            desired,
            getActiveCatalog().modelRegistry,
            displayPricingProvider(target.providerId),
          );
        } catch (err) {
          if (err instanceof Error && err.name === 'ModelPriceTimeOfUseUnsupportedError') {
            throwIpcError('INVALID_PARAMS', err.message);
          }
          log.warn('model price override persist failed', {
            providerId: target.providerId,
            agent: target.agent,
            modelId: target.modelId,
            error: err instanceof Error ? err.message : String(err),
          });
          throwIpcError('INTERNAL', 'failed to persist model price override');
        }
        deps.broadcastReferenceModelPricingChanged();
        return readPriceView(target);
      });
    },

    'maker:model-visibility:sync': ([dataOwnerId, ownerGeneration, map, policy]) => {
      syncModelVisibilityMirrorForOwner(
        map,
        { dataOwnerId, ownerGeneration },
        getActiveDataOwnerPushStamp(),
        isAppSessionBoundaryPending(),
        () => deps.broadcastProviderChanged(),
        policy,
      );
      return undefined;
    },

    'maker:provider:order:set': async ([input]) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throwIpcError('INVALID_PARAMS', 'invalid provider order input');
      }
      const value = input as Record<string, unknown>;
      const requestedOwner = assertRequestedOwner(
        value.dataOwnerId,
        value.ownerGeneration,
        'active account changed before persisting provider order',
      );
      const ids = value.providerIds;
      if (
        !Array.isArray(ids)
        || ids.length === 0
        || ids.length > MAX_PROVIDER_ORDER_ITEMS
        || ids.some(
          (id) => typeof id !== 'string' || id.length === 0 || id.length > MAX_DISABLE_ID_LENGTH,
        )
        || new Set(ids).size !== ids.length
      ) {
        throwIpcError('INVALID_PARAMS', 'providerIds must be a bounded unique non-empty string[]');
      }
      const ownerScope = captureOwnerScope();
      return enqueueDisableWrite(() => {
        assertCanWrite(ownerScope, 'active account changed before persisting provider order');
        assertRequestedOwner(
          requestedOwner.dataOwnerId,
          requestedOwner.ownerGeneration,
          'active account changed before persisting provider order',
        );
        const catalogIds = new Set([...deps.listProviderIds(), ...deps.getSelectableCatalog().providers.map(provider => provider.id)]);
        const requestedIds = ids as string[];
        if (requestedIds.some((id) => !catalogIds.has(id))) {
          throwIpcError('INVALID_PARAMS', 'providerIds must belong to the current provider catalog');
        }
        try {
          const changed = setProviderOrder(requestedIds);
          if (changed) deps.broadcastProviderChanged();
        } catch (err) {
          log.warn('provider display order persist failed', {
            error: err instanceof Error ? err.message : String(err),
          });
          throwIpcError('INTERNAL', 'failed to persist provider order');
        }
        return { ok: true as const };
      });
    },

    'maker:provider:presentation:set': async ([input]) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throwIpcError('INVALID_PARAMS', 'Invalid presentation');
      }
      const value = input as Record<string, unknown>;
      const requestedOwner = assertRequestedOwner(value.dataOwnerId, value.ownerGeneration);
      const providerId = value.providerId ?? 'openai';
      if (typeof providerId !== 'string' || !providerId) {
        throwIpcError('INVALID_PARAMS', 'Invalid provider');
      }
      const ownerScope = captureOwnerScope();
      return enqueueDisableWrite(async () => {
        assertCanWrite(ownerScope, 'active account changed before persisting provider presentation');
        assertRequestedOwner(requestedOwner.dataOwnerId, requestedOwner.ownerGeneration);
        const provider = (await deps.listProviderViews()).find((p) => p.id === providerId);
        assertCanWrite(ownerScope, 'active account changed before persisting provider presentation');
        assertRequestedOwner(requestedOwner.dataOwnerId, requestedOwner.ownerGeneration);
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
            (value.action === 'appearance' && provider.source !== 'user')
            || (icon !== undefined
              && (value.action !== 'appearance'
                || (icon !== null && !isProviderConnectionIcon(icon) && !isProviderConnectionImage(icon))))
          ) {
            throwIpcError('INVALID_PARAMS', 'Invalid connection artwork');
          }
          const assertPresentationWritable = () => {
            assertCanWrite(ownerScope, 'active account changed before persisting provider presentation');
            assertRequestedOwner(requestedOwner.dataOwnerId, requestedOwner.ownerGeneration);
          };
          const isSameRequestedOwner = () =>
            !isAppSessionBoundaryPending()
            && activeOwnerScopeKey() === ownerScope
            && getActiveDataOwnerPushStamp().dataOwnerId === requestedOwner.dataOwnerId
            && getActiveDataOwnerPushStamp().ownerGeneration === requestedOwner.ownerGeneration;
          if (provider.source === 'builtin') {
            await setProviderPresentation(providerId, { name }, { assertWritable: assertPresentationWritable });
          } else {
            const id = storedCustomProviderId(providerId);
            const current = await getCustomProvider(id);
            assertPresentationWritable();
            if (!current) throwIpcError('NOT_FOUND', 'Provider not found');
            const icons = icon === undefined ? {} : readProviderConnectionIcons();
            const previousIcon = Object.prototype.hasOwnProperty.call(icons, providerId)
              ? icons[providerId]
              : null;
            if (icon !== undefined) {
              await setProviderConnectionIcon(
                providerId,
                icon as ConnectionArtwork | null,
                { assertWritable: assertPresentationWritable },
              );
            }
            if (name && current.name !== name) {
              try {
                assertPresentationWritable();
                if (!(await renameCustomProvider(id, name, Date.now(), { assertWritable: assertPresentationWritable }))) {
                  throwIpcError('NOT_FOUND', 'Provider not found');
                }
              } catch (error) {
                if (!deps.isProfileHeld() && isSameRequestedOwner()) {
                  if (icon !== undefined) {
                    await setProviderConnectionIcon(
                      providerId,
                      previousIcon ?? null,
                      { assertWritable: assertPresentationWritable },
                    ).catch(() => {});
                  }
                }
                throw error;
              }
              const sameOwnerAfterCommit = isSameRequestedOwner();
              if (sameOwnerAfterCommit && !deps.isProfileHeld() && provider.auth?.method === 'oauth') {
                await setProviderPresentation(
                  providerId,
                  { name },
                  { assertWritable: assertPresentationWritable },
                ).catch(() => {
                  log.warn('Failed to record OAuth provider presentation name', { providerId });
                });
              }
              if (sameOwnerAfterCommit) {
                try {
                  await deps.refreshCustomProviders();
                } catch (refreshError) {
                  log.warn('Failed to refresh custom providers after rename', {
                    providerId,
                    error: refreshError instanceof Error ? refreshError.message : String(refreshError),
                  });
                }
              }
            }
          }
        } else if (value.action === 'resetName' && provider.source === 'builtin') {
          await setProviderPresentation(providerId, { name: null }, {
            assertWritable: () => {
              assertCanWrite(ownerScope, 'active account changed before persisting provider presentation');
              assertRequestedOwner(requestedOwner.dataOwnerId, requestedOwner.ownerGeneration);
            },
          });
        } else if (value.action === 'remove' && provider.source === 'builtin') {
          if (provider.connected) throwIpcError('INVALID_PARAMS', 'Disconnect the provider first');
          await setProviderPresentation(providerId, { removed: true }, {
            assertWritable: () => {
              assertCanWrite(ownerScope, 'active account changed before persisting provider presentation');
              assertRequestedOwner(requestedOwner.dataOwnerId, requestedOwner.ownerGeneration);
            },
          });
        } else if (value.action === 'restore' && provider.source === 'builtin') {
          await setProviderPresentation(providerId, { removed: false }, {
            assertWritable: () => {
              assertCanWrite(ownerScope, 'active account changed before persisting provider presentation');
              assertRequestedOwner(requestedOwner.dataOwnerId, requestedOwner.ownerGeneration);
            },
          });
        } else {
          throwIpcError('INVALID_PARAMS', 'Invalid presentation action');
        }
        assertSameOwner(ownerScope, 'active account changed after persisting provider presentation');
        assertRequestedOwner(requestedOwner.dataOwnerId, requestedOwner.ownerGeneration);
        deps.broadcastProviderChanged();
        return undefined;
      });
    },

    'maker:provider:remote-access:set': async ([input]) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throwIpcError('INVALID_PARAMS', 'invalid input');
      }
      const value = input as Record<string, unknown>;
      if (typeof value.providerId !== 'string' || value.providerId.length === 0 || value.providerId.length > 256) {
        throwIpcError('INVALID_PARAMS', 'providerId required');
      }
      if (typeof value.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled required');
      const ownerScope = captureOwnerScope();
      const providers = await deps.listProviderViews();
      assertCanWrite(ownerScope, 'active account changed before persisting remote provider access');
      const provider = providers.find((item) => item.id === value.providerId);
      if (!provider) throwIpcError('INVALID_PARAMS', `unknown providerId "${value.providerId}"`);
      if (provider.subscriptionPoolAlias) {
        throwIpcError('PRECONDITION_FAILED', 'provider is merged into an account pool');
      }
      if (value.enabled && !supportsRemoteProviderInvocation(provider.id)) {
        throwIpcError('PRECONDITION_FAILED', 'provider does not support remote access');
      }
      try {
        await deps.setRemoteProviderInvocationEnabled(value.providerId, value.enabled);
      } catch (err) {
        if (isIpcError(err)) throw err;
        log.warn('remote provider access persist failed', {
          providerId: value.providerId,
          error: err instanceof Error ? err.message : String(err),
        });
        throwIpcError('INTERNAL', 'failed to persist remote provider access');
      }
      assertSameOwner(ownerScope, 'active account changed after persisting remote provider access');
      deps.broadcastProviderChanged();
      return { ok: true as const, enabled: value.enabled };
    },

    'maker:provider:run-location:set': ([input]) => {
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        throwIpcError('INVALID_PARAMS', 'invalid input');
      }
      const value = input as Record<string, unknown>;
      if (typeof value.providerId !== 'string' || value.providerId.length === 0 || value.providerId.length > 256) {
        throwIpcError('INVALID_PARAMS', 'providerId required');
      }
      if (
        value.location !== null
        && (typeof value.location !== 'string' || !value.location || value.location.length > 256)
      ) {
        throwIpcError('INVALID_PARAMS', 'location must be a computer id, "local" or null');
      }
      const ownerScope = captureOwnerScope();
      assertCanWrite(ownerScope, 'active account changed before persisting provider run location');
      setProviderRunLocation(value.providerId, value.location as string | null);
      deps.broadcastProviderChanged();
      return { ok: true as const };
    },

    'maker:subagent-model-settings:get': () => {
      return subagentSettingsWire(deps.isProfileHeld());
    },

    'maker:subagent-model-settings:reset': async () => {
      const ownerScope = captureOwnerScope();
      return enqueueSubagentWrite(async () => {
        assertCanWrite(ownerScope, 'active account changed before resetting subagent settings');
        const needsCodexRestart =
          codexSpawnConfigChanged(readSubagentModelSettings(), SUBAGENT_MODEL_SETTINGS_DEFAULTS)
          && deps.hasCodexRuntime();
        return applySubagentMutation(needsCodexRestart, ownerScope, () => {
          resetSubagentModelSettings();
          return subagentSettingsWire(false);
        });
      });
    },

    'maker:subagent-model-settings:set': async ([patch]) => {
      const ownerScope = captureOwnerScope();
      const parsedPatch = parseSubagentModelSettingsPatch(patch);
      return enqueueSubagentWrite(async () => {
        assertCanWrite(ownerScope, 'active account changed before updating subagent settings');
        const current = readSubagentModelSettings();
        const parsed = reconcileSubagentModelSettingsPatch(parsedPatch, current);
        const needsCodexRestart =
          codexSpawnConfigChanged(current, { ...current, ...parsed })
          && deps.hasCodexRuntime();
        return applySubagentMutation(needsCodexRestart, ownerScope, () => {
          writeSubagentModelSettingsPatch(parsed);
          return subagentSettingsWire(false);
        });
      });
    },
  };
}
