import { pickModelMetadata } from '@cindy/model-providers';

import { defaultEffortForCapabilities, type CatalogModel } from '@cindy/model-providers';
import type { CodexModelListItem } from '@cindy/maker-core';


interface CodexModelRaw {
  slug?: unknown;
  display_name?: unknown;
  description?: unknown;
  context_window?: unknown;
  max_context_window?: unknown;
  input_modalities?: unknown;
  visibility?: unknown;
  supported_in_api?: unknown;
  default_reasoning_level?: unknown;
  supported_reasoning_levels?: unknown;
  priority?: unknown;
  service_tiers?: unknown;
  additional_speed_tiers?: unknown;
}

const CODEX_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);

const INTERNAL_CODEX_MODEL_IDS: ReadonlySet<string> = new Set(['codex-auto-review']);

function isInternalCodexModelId(id: string): boolean {
  return INTERNAL_CODEX_MODEL_IDS.has(id);
}

function positiveTokens(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

export function mapCodexModelsToCatalog(raw: unknown): CatalogModel[] {
  const models =
    raw && typeof raw === 'object' && Array.isArray((raw as { models?: unknown }).models)
      ? ((raw as { models: unknown[] }).models as CodexModelRaw[])
      : [];
  const out: CatalogModel[] = [];
  for (const m of models) {
    if (!m || typeof m !== 'object') continue;
    if (m.visibility !== 'list' || m.supported_in_api !== true) continue;
    const slug = str(m.slug);
    if (!slug || isInternalCodexModelId(slug)) continue;
    const efforts = Array.isArray(m.supported_reasoning_levels)
      ? m.supported_reasoning_levels
          .map((e) => (e && typeof e === 'object' ? str((e as { effort?: unknown }).effort) : null))
          .filter((e): e is string => e != null && CODEX_EFFORTS.has(e))
      : [];
    const displayName = str(m.display_name) ?? slug;
    const contextWindowVerified = positiveTokens(m.context_window);
    const contextWindow = contextWindowVerified
      ? (m.context_window as number)
      : Math.min(272_000, positiveTokens(m.max_context_window) ? m.max_context_window : 272_000);
    const contextWindowMax =
      positiveTokens(m.max_context_window) &&
      (!contextWindowVerified || m.max_context_window >= contextWindow)
        ? m.max_context_window
        : undefined;
    const requestedDefault = str(m.default_reasoning_level);
    const defaultEffort =
      requestedDefault && efforts.includes(requestedDefault)
        ? (requestedDefault as CatalogModel['defaultEffort'])
        : defaultEffortForCapabilities(efforts as CatalogModel['efforts']);
    const inputModalities =
      Array.isArray(m.input_modalities) &&
      m.input_modalities.every((value) => typeof value === 'string')
        ? (m.input_modalities as string[])
        : undefined;
    const priority =
      typeof m.priority === 'number' && Number.isFinite(m.priority) ? m.priority : 50;
    const speedTiers = [
      ...(Array.isArray(m.service_tiers) ? m.service_tiers.map(tier => tier?.id) : []),
      ...(Array.isArray(m.additional_speed_tiers) ? m.additional_speed_tiers : []),
    ];
    const supportsFastMode = Array.isArray(m.service_tiers) || Array.isArray(m.additional_speed_tiers)
      ? speedTiers.some(tier => tier === 'priority' || tier === 'fast') : undefined;

    const model: CatalogModel = {
      id: slug,
      discoveredMetadata: pickModelMetadata({
        name: str(m.display_name),
        description: str(m.description),
        contextWindow: m.context_window,
        supportsImageInput:
          inputModalities !== undefined ? inputModalities.includes('image') : undefined,
        supportsAudioInput:
          inputModalities !== undefined ? inputModalities.includes('audio') : undefined,
        efforts: Array.isArray(m.supported_reasoning_levels) ? efforts : undefined,
        defaultEffort: m.default_reasoning_level,
        supportsFastMode,
      }),
      name: displayName,
      group: 'gpt',
      sortOrder: priority,
      description: str(m.description) ?? undefined,
      contextWindow,
      ...(contextWindowMax !== undefined ? { contextWindowMax } : {}),
      ...(inputModalities !== undefined
        ? {
            supportsImageInput: inputModalities.includes('image'),
            supportsAudioInput: inputModalities.includes('audio'),
          }
        : {}),
      ...(contextWindowVerified ? { contextWindowVerified: true } : {}),
      efforts: efforts as CatalogModel['efforts'],
      defaultEffort,
      status: 'active',
      defaultEnabled: true,
    };
    if (efforts.includes('xhigh')) model.effortDisplayNames = { xhigh: 'Extra High' };
    if (supportsFastMode !== undefined) model.supportsFastMode = supportsFastMode;
    model.supportsUltrafastMode = speedTiers.includes('ultrafast');
    out.push(model);
  }
  return out;
}

export function mapCodexAppServerModelsToCatalog(
  models: readonly CodexModelListItem[],
): CatalogModel[] {
  const out: CatalogModel[] = [];
  const seen = new Set<string>();
  for (const [index, raw] of models.entries()) {
    if (!raw || raw.hidden === true) continue;
    const modelId = str(raw.model);
    const itemId = str(raw.id);
    if (
      (modelId && isInternalCodexModelId(modelId)) ||
      (itemId && isInternalCodexModelId(itemId))
    ) {
      continue;
    }
    const slug = modelId ?? itemId;
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);

    const efforts = Array.isArray(raw.supportedReasoningEfforts)
      ? raw.supportedReasoningEfforts
          .map((item) => (item && typeof item === 'object' ? str(item.reasoningEffort) : null))
          .filter((effort): effort is string => effort != null && CODEX_EFFORTS.has(effort))
      : [];
    const requestedDefault = str(raw.defaultReasoningEffort);
    const defaultEffort =
      requestedDefault && efforts.includes(requestedDefault)
        ? (requestedDefault as CatalogModel['defaultEffort'])
        : defaultEffortForCapabilities(efforts as CatalogModel['efforts']);
    const tiers = [
      ...(Array.isArray(raw.serviceTiers) ? raw.serviceTiers.map((tier) => tier?.id) : []),
      ...(Array.isArray(raw.additionalSpeedTiers) ? raw.additionalSpeedTiers : []),
    ];
    const supportsFastMode = tiers.some((tier) => tier === 'priority' || tier === 'fast');
    const inputModalities =
      Array.isArray(raw.inputModalities) &&
      raw.inputModalities.every((value) => typeof value === 'string')
        ? raw.inputModalities
        : undefined;
    const model: CatalogModel = {
      id: slug,
      discoveredMetadata: pickModelMetadata({
        name: str(raw.displayName),
        description: str(raw.description),
        supportsImageInput:
          inputModalities !== undefined ? inputModalities.includes('image') : undefined,
        supportsAudioInput:
          inputModalities !== undefined ? inputModalities.includes('audio') : undefined,
        efforts: Array.isArray(raw.supportedReasoningEfforts) ? efforts : undefined,
        defaultEffort: requestedDefault,
        supportsFastMode:
          Array.isArray(raw.serviceTiers) || Array.isArray(raw.additionalSpeedTiers)
            ? supportsFastMode
            : undefined,
      }),
      name: str(raw.displayName) ?? slug,
      group: 'gpt',
      sortOrder: index,
      ...(str(raw.description) ? { description: raw.description } : {}),
      contextWindow: 272_000,
      ...(inputModalities !== undefined
        ? {
            supportsImageInput: inputModalities.includes('image'),
            supportsAudioInput: inputModalities.includes('audio'),
          }
        : {}),
      efforts: efforts as CatalogModel['efforts'],
      defaultEffort,
      status: 'active',
      defaultEnabled: true,
      ...(Array.isArray(raw.serviceTiers) || Array.isArray(raw.additionalSpeedTiers)
        ? { supportsFastMode }
        : {}),
      supportsUltrafastMode: tiers.includes('ultrafast'),
    };
    if (efforts.includes('xhigh')) model.effortDisplayNames = { xhigh: 'Extra High' };
    out.push(model);
  }
  return out;
}

