import { pickModelMetadata } from './modelMetadataLayers.js';

export interface DirectoryMediaModel {
  id: string;
  name: string;
  mode: 'image_generation' | 'video_generation' | 'audio_speech';
  modalities: { input: string[]; output: string[] };
  description?: string;
}

export interface PresetMedia {
  protocol: string;
  models: DirectoryMediaModel[];
}

export function isMediaProtocol(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9-]{2,63}$/.test(value);
}

export function readDirectoryMediaModel(value: unknown): DirectoryMediaModel | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const { id, mode } = value as Record<string, unknown>;
  if (typeof id !== 'string' || id.length === 0 || id.length > 448 || id !== id.trim() || /[\x00-\x1f\x7f*]/.test(id)) return;
  if (mode !== 'image_generation' && mode !== 'video_generation' && mode !== 'audio_speech') return;
  const { name, modalities, description } = pickModelMetadata(value);
  const output = mode === 'image_generation' ? 'image' : mode === 'video_generation' ? 'video' : 'audio';
  if (!name?.trim() || !modalities?.output.includes(output) || !modalities.input.includes('text')) return;
  return { id, mode, name, modalities, ...(description ? { description } : {}) };
}

export function readPresetMedia(value: unknown, chatModels: { id: string }[]): PresetMedia | undefined {
  if (!value || typeof value !== 'object') return;
  const { protocol, models: items } = value as Record<string, unknown>;
  if (!isMediaProtocol(protocol) || !Array.isArray(items) || items.length > 64) return;
  const models: DirectoryMediaModel[] = [];
  const seen = new Set(chatModels.map(model => model.id));
  for (const item of items) {
    const model = readDirectoryMediaModel(item);
    if (!model || seen.has(model.id) || model.id.includes('/') || model.id.length > 256) continue;
    seen.add(model.id);
    models.push(model);
  }
  return models.length ? { protocol, models } : undefined;
}
