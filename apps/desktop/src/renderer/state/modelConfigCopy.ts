import { EFFORT_VALUES } from '@cindy/model-providers';

import { isSelectableVendor } from '@/lib/agentVendors';
import type { Effort } from '@/lib/userPreferences.types';

import type { ModelEngine } from './modelEnginePrefs';

export const MODEL_PRESET_SLOT_ID = '*';

export interface ModelConfigCopy {
  providerId: string;
  modelId: string;
  agent: ModelEngine;
  effort?: Effort;
  fast?: true | 'ultrafast';
}

export function isUsableModelProviderId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value !== MODEL_PRESET_SLOT_ID;
}

export function isCanonicalModelEffort(value: unknown): value is Effort {
  return typeof value === 'string' && (EFFORT_VALUES as readonly string[]).includes(value);
}

export function normalizeModelConfigCopy(raw: {
  providerId?: unknown;
  modelId?: unknown;
  agent?: unknown;
  effort?: unknown;
  fast?: unknown;
}): ModelConfigCopy | null {
  const providerId = typeof raw.providerId === 'string' ? raw.providerId.trim() : '';
  const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim() : '';
  if (!isUsableModelProviderId(providerId) || !modelId) return null;
  if (!isSelectableVendor(raw.agent)) return null;
  const config: ModelConfigCopy = { providerId, modelId, agent: raw.agent };
  if (isCanonicalModelEffort(raw.effort)) config.effort = raw.effort;
  if (raw.fast === true) config.fast = true;
  else if (raw.fast === 'ultrafast') config.fast = 'ultrafast';
  return config;
}

export function modelConfigCopyIdentity(config: ModelConfigCopy): string {
  return [
    config.providerId,
    config.modelId,
    config.agent,
    config.effort ?? '',
    config.fast === undefined ? '0' : config.fast === 'ultrafast' ? 'ultrafast' : '1',
  ].join(' ');
}
