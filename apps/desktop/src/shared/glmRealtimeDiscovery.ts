import type { ProviderRuntimeModelConfig } from '@cindy/model-providers';

export const GLM_REALTIME_FLASH = 'glm-realtime-flash';
export const GLM_API_BASE = 'https://open.bigmodel.cn/api/paas/v4';

export function isGlmApiBase(base: string) {
  return base === GLM_API_BASE || base === GLM_API_BASE + '/';
}

export function isGlmPresetRoute(base: string, presetId?: string) {
  return presetId === 'zhipu-glm-cn' && (
    isGlmApiBase(base) || /^https:\/\/open\.bigmodel\.cn\/api\/(?:coding\/paas\/v4|anthropic)\/?$/.test(base)
  );
}

export function hasGlmFlashDiscovery(model?: ProviderRuntimeModelConfig) {
  const found = model?.discoveredMetadata;
  return model?.id === GLM_REALTIME_FLASH && found?.mode === 'realtime'
    && found.modalities?.input.includes('audio') === true && found.modalities.output.includes('audio');
}

export function clearGlmFlashDiscovery(model: ProviderRuntimeModelConfig): ProviderRuntimeModelConfig {
  if (!hasGlmFlashDiscovery(model)) return model;
  const { modalities: _modalities, ...metadata } = model.discoveredMetadata!;
  return { ...model, discoveredMetadata: metadata };
}
