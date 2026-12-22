import { getCachedCapabilities, type ModelDescriptor } from '@/hooks/useAgentCapabilities';
import type { Effort } from '@/lib/userPreferences.types';

export interface ModelDefinition {
  id: string;
  label: string;
  description: string;
  efforts: readonly Effort[];
  defaultEffort: Effort | null;
  vendorKey: 'cc' | 'codex' | 'pi';
  contextWindow?: number;
  supportsFastMode?: boolean;
  sortOrder?: number;
  defaultEnabled?: boolean;
  newSessionDefault?: ('claude-code' | 'codex' | 'pi')[];
}

function toLegacy(m: ModelDescriptor, vendorKey: 'cc' | 'codex' | 'pi'): ModelDefinition {
  return {
    id: m.id,
    label: m.displayName,
    description: m.description ?? '',
    efforts: m.efforts,
    defaultEffort: m.defaultEffort,
    vendorKey,
    contextWindow: m.contextWindow,
    supportsFastMode: m.supportsFastMode,
    sortOrder: m.sortOrder,
    defaultEnabled: m.defaultEnabled,
    newSessionDefault: m.newSessionDefault,
  };
}

function allCachedModels(deviceId?: string): ModelDefinition[] {
  const cc = getCachedCapabilities('claude-code', deviceId);
  const codex = getCachedCapabilities('codex', deviceId);
  return [
    ...(cc?.availableModels ?? []).map((m) => toLegacy(m, 'cc')),
    ...(codex?.availableModels ?? []).map((m) => toLegacy(m, 'codex')),
  ];
}

export const MODELS = new Proxy([] as ModelDefinition[], {
  get(_t, prop) {
    const arr = allCachedModels();
    // @ts-expect-error proxy index forward
    return arr[prop];
  },
}) as readonly ModelDefinition[];

export function getEffortsForModel(modelId: string, deviceId?: string): readonly Effort[] {
  return getModelById(modelId, deviceId)?.efforts ?? [];
}

export function downgradeEffort(
  currentEffort: Effort,
  newModelId: string,
  deviceId?: string,
): Effort | null {
  const allowed = getEffortsForModel(newModelId, deviceId);
  if (allowed.length === 0) return null;
  if (allowed.includes(currentEffort)) return currentEffort;
  return allowed[allowed.length - 1];
}

export function getModelById(modelId: string, deviceId?: string): ModelDefinition | undefined {
  const all = allCachedModels(deviceId);
  if (modelId === 'gpt-5-codex') {
    return all.find((m) => m.id === 'gpt-5.5');
  }
  if (modelId === 'claude-haiku-4-5-20251001') {
    return all.find((m) => m.id === 'claude-haiku-4-5');
  }
  return all.find((m) => m.id === modelId);
}

function agentKindForVendor(vendorKey: 'cc' | 'codex' | 'pi'): 'claude-code' | 'codex' | 'pi' {
  return vendorKey === 'codex' ? 'codex' : vendorKey === 'pi' ? 'pi' : 'claude-code';
}

export function getModelsForVendor(
  vendorKey: 'cc' | 'codex' | 'pi',
  deviceId?: string,
): readonly ModelDefinition[] {
  const caps = getCachedCapabilities(agentKindForVendor(vendorKey), deviceId);
  return (caps?.availableModels ?? []).map((m) => toLegacy(m, vendorKey));
}

function firstByCatalogOrder(models: readonly ModelDefinition[]): ModelDefinition | undefined {
  const byOrder = (a: ModelDefinition, b: ModelDefinition): number =>
    (a.sortOrder ?? Number.POSITIVE_INFINITY) - (b.sortOrder ?? Number.POSITIVE_INFINITY);
  const visible = models.filter((m) => m.defaultEnabled !== false);
  const pool = visible.length > 0 ? visible : models;
  return pool.slice().sort(byOrder)[0];
}

function defaultMarkerAgentForVendor(
  vendorKey: 'cc' | 'codex' | 'pi',
): 'claude-code' | 'codex' | 'pi' {
  if (vendorKey === 'cc') return 'claude-code';
  return vendorKey;
}

export function newSessionDefaultModelId(
  vendorKey: 'cc' | 'codex' | 'pi',
  deviceId?: string,
): string | null {
  const agent = defaultMarkerAgentForVendor(vendorKey);
  const flagged = getModelsForVendor(vendorKey, deviceId).filter(
    (m) => m.defaultEnabled !== false && (m.newSessionDefault?.includes(agent) ?? false),
  );
  return firstByCatalogOrder(flagged)?.id ?? null;
}

export function getDefaultModelForVendor(
  vendorKey: 'cc' | 'codex' | 'pi',
  deviceId?: string,
): ModelDefinition {
  const list = getModelsForVendor(vendorKey, deviceId);
  if (list.length === 0) {
    return {
      id: coldStartModelIdForVendor(vendorKey),
      label: coldStartLabelForVendor(vendorKey),
      description: '',
      efforts: [],
      defaultEffort: null,
      vendorKey,
    };
  }
  const flaggedId = newSessionDefaultModelId(vendorKey, deviceId);
  const flagged = flaggedId ? list.find((m) => m.id === flaggedId) : undefined;
  return flagged ?? firstByCatalogOrder(list) ?? list[0];
}

const COLD_START_CC_MODEL_ID = 'claude-opus-5-5';
const COLD_START_CODEX_MODEL_ID = 'gpt-6.3-astra';
const COLD_START_PI_MODEL_ID = 'claude-sonnet-5-5';

export function coldStartModelIdForVendor(vendorKey: 'cc' | 'codex' | 'pi'): string {
  return vendorKey === 'codex'
    ? COLD_START_CODEX_MODEL_ID
    : vendorKey === 'pi'
      ? COLD_START_PI_MODEL_ID
      : COLD_START_CC_MODEL_ID;
}

function coldStartLabelForVendor(vendorKey: 'cc' | 'codex' | 'pi'): string {
  return vendorKey === 'codex' ? 'GPT-6.3 Astra' : vendorKey === 'pi' ? 'Sonnet 5.5' : 'Opus 5.5';
}
