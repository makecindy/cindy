import type { Provider } from '@cindy/model-providers';

import {
  AUXILIARY_MODEL_CHAIN_MAX,
  isAuxiliaryModelRef,
  parseAuxiliaryModelRef,
} from './auxiliaryModelChain.js';
import { decodeCatalogModelPin } from './catalogModelPin.js';
import { isUtilityModelProviderKind } from './utilityModelProfiles.js';
import type { AuxiliaryDisplayError } from './auxiliaryModelHealth.js';

export interface AuxiliaryModelSettings {
  models: string[];
}

export type AuxiliaryModelSettingsPatch = Partial<AuxiliaryModelSettings>;

export const AUXILIARY_MODEL_SETTINGS_DEFAULTS: AuxiliaryModelSettings = {
  models: [],
};

export const AUXILIARY_MODEL_PIN_MAX_LENGTH = 768;

export interface AuxiliaryModelOption {
  id: string;
  label: string;
  group: string;
  providerId: string;
  agentKind: 'codex' | 'claude-code' | 'pi';
  modelId: string;
  modelName: string;
  defaultEnabled?: boolean;
  icon?: string;
  budget: boolean;
  subscription: boolean;
  routing?: Provider['routing'];
  agentSuffix: string;
  available: boolean;
  route?: { kind: 'route' | 'merged'; name: string; members: number };
}

export const OWN_ROUTES_PROVIDER_ID = 'sroute:mine';

export interface AuxiliaryModelSettingsState extends AuxiliaryModelSettings {
  isCustomized: boolean;
  customizedKeys: string[];
  defaults: AuxiliaryModelSettings;
  options: AuxiliaryModelOption[];
}

export type AuxiliaryModelSettingsTestResult =
  | { ok: true; tested: string[] }
  | ({ ok: false; model: string } & AuxiliaryDisplayError);

export type AuxiliaryModelSaveResult = AuxiliaryModelSettingsState | Extract<AuxiliaryModelSettingsTestResult, { ok: false }>;

function containsControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

export function normalizeAuxiliaryModelRef(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (
    !trimmed
    || trimmed.length > AUXILIARY_MODEL_PIN_MAX_LENGTH
    || containsControlCharacter(trimmed)
    || !isAuxiliaryModelRef(trimmed)
  ) {
    return null;
  }
  return trimmed;
}

export function normalizeAuxiliaryModelList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const models: string[] = [];
  for (const entry of value) {
    const ref = normalizeAuxiliaryModelRef(entry);
    if (!ref || models.includes(ref)) continue;
    models.push(ref);
    if (models.length >= AUXILIARY_MODEL_CHAIN_MAX) break;
  }
  return models;
}

export function isValidAuxiliaryModelRefInput(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  return normalizeAuxiliaryModelRef(value) === value;
}

export function isValidAuxiliaryModelListInput(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  if (value.length > AUXILIARY_MODEL_CHAIN_MAX) return false;
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isValidAuxiliaryModelRefInput(entry) || seen.has(entry)) return false;
    seen.add(entry);
  }
  return true;
}

export function isCustomAuxiliaryModelList(models: readonly string[]): boolean {
  return models.length > 0;
}

export function describeAuxiliaryModelRef(ref: string): {
  providerId: string;
  agentKind: 'codex' | 'claude-code' | 'pi';
  model: string;
} | null {
  const parsed = parseAuxiliaryModelRef(ref);
  if (!parsed) return null;
  if (parsed.kind === 'catalog') return parsed.route;
  return {
    providerId: parsed.id.startsWith('codex-') ? 'openai' : 'xd',
    agentKind: 'codex',
    model: parsed.id,
  };
}

export function isCatalogAuxiliaryRef(value: string): boolean {
  return decodeCatalogModelPin(value) !== null;
}

export function isProfileAuxiliaryRef(value: string): boolean {
  return isUtilityModelProviderKind(value);
}
