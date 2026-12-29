import {
  isModelDisabledWithUniqueLegacyBasename,
  isProviderDisabled,
  type ModelDisableOverrides,
} from '@cindy/model-providers';

import type { GhostDirectMediaOperation } from '../../shared/ghost.js';
import { filterEnabledGatewayMediaModels } from './mediaModelsCore.js';

const GATEWAY_PROVIDER_ID = 'xd';

export interface PluginMediaGatewayModel {
  id: string;
  mode?: string;
  availability?: 'available' | 'requires_payment';
  defaultEnabled?: boolean;
  modalities?: { input: string[]; output: string[] };
}

export interface PluginMediaModelSources {
  models: readonly PluginMediaGatewayModel[];
  overrides: ModelDisableOverrides;
  isVisible(modelId: string, defaultEnabled: boolean | undefined, kind: 'image' | 'video'): boolean;
}

export function pluginMediaModelAllowed(
  sources: PluginMediaModelSources,
  model: string,
  operation: GhostDirectMediaOperation,
): boolean {
  if (operation === 'audio.speech' || operation === 'audio.transcribe') {
    const mode = operation === 'audio.speech' ? 'audio_speech' : 'audio_transcription';
    const audioModels = sources.models.filter(candidate => candidate.mode === mode);
    return !isProviderDisabled(sources.overrides, GATEWAY_PROVIDER_ID)
      && audioModels.some(candidate => candidate.id === model && candidate.availability === 'available')
      && !isModelDisabledWithUniqueLegacyBasename(
        sources.overrides, GATEWAY_PROVIDER_ID, model, audioModels.map(candidate => candidate.id));
  }
  const kind = operation === 'image.generate' || operation === 'image.edit' ? 'image' : 'video';
  const capability = operation === 'image.edit' ? 'image.edit' : kind === 'image' ? 'image.generate' : 'video.generate';
  return filterEnabledGatewayMediaModels(sources.models, capability, sources.overrides)
    .some(candidate => candidate.id === model && sources.isVisible(model, candidate.defaultEnabled, kind));
}
