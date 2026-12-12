export type CindyCapabilityKind = 'image' | 'video' | 'embed';

export type CindyCoreMediaType = 'image' | 'video';

export function selectExecutableCoreMediaModels<T extends { id: string; providerId?: string; mode?: string }>(
  models: readonly T[],
  type: CindyCoreMediaType,
  isExecutable: (model: T) => boolean = () => true,
): T[] {
  const mode = type === 'image' ? 'image_generation' : 'video_generation';
  const seen = new Set<string>();
  return models.filter((model) => {
    if (model.mode !== mode || !isExecutable(model)) return false;
    const key = JSON.stringify([model.providerId, model.id]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export interface CindyMediaProviderSlice {
  id: string;
  imageModels?: { id: string; name: string; defaultEnabled?: boolean }[];
  imageDefaults?: { standard: string; draft?: string; best?: string };
  videoModels?: { id: string; name: string; defaultEnabled?: boolean }[];
  videoDefaults?: { standard: string; draft?: string; best?: string };
  embeddingModels?: { id: string; name: string; defaultEnabled?: boolean }[];
  embeddingDefaults?: { standard: string; draft?: string; best?: string };
}

export interface CindyMediaCatalogConfig {
  models: Array<{
    id: string;
    label: string;
    providerId: string;
    supportsEdit: boolean;
  }>;
  defaults: { standard: string; draft: string; best: string } | null;
}

const EMBED_DISPATCH_PROVIDER_ID = 'xd';

export function deriveCindyMediaConfig(
  providers: readonly CindyMediaProviderSlice[],
  kind: CindyCapabilityKind,
  isModelDisabled?: (providerId: string, modelId: string) => boolean,
  isProviderReady?: (providerId: string) => boolean,
  isProviderEditReady?: (providerId: string) => boolean,
  isModelVisible?: (
    providerId: string,
    modelId: string,
    defaultEnabled?: boolean,
  ) => boolean,
): CindyMediaCatalogConfig {
  const models: Array<{ id: string; label: string; providerId: string; supportsEdit: boolean }> = [];
  const seen = new Set<string>();
  let rawDefaults: { standard: string; draft?: string; best?: string } | undefined;
  for (const p of providers) {
    if (isProviderReady && !isProviderReady(p.id)) continue;
    if (kind === 'embed' && p.id !== EMBED_DISPATCH_PROVIDER_ID) continue;
    const list =
      kind === 'image' ? p.imageModels : kind === 'video' ? p.videoModels : p.embeddingModels;
    for (const m of list ?? []) {
      if (seen.has(m.id)) continue;
      if (isModelDisabled?.(p.id, m.id)) continue;
      if (isModelVisible && !isModelVisible(p.id, m.id, m.defaultEnabled)) continue;
      seen.add(m.id);
      models.push({
        id: m.id,
        label: m.name,
        providerId: p.id,
        supportsEdit: isProviderEditReady ? isProviderEditReady(p.id) : true,
      });
    }
    const d =
      kind === 'image'
        ? p.imageDefaults
        : kind === 'video'
          ? p.videoDefaults
          : p.embeddingDefaults;
    if (!rawDefaults && d) rawDefaults = d;
  }
  if (models.length === 0) return { models, defaults: null };
  const valid = (id: string | undefined): string | null =>
    id !== undefined && seen.has(id) ? id : null;
  const standard = valid(rawDefaults?.standard) ?? models[0].id;
  return {
    models,
    defaults: {
      standard,
      draft: valid(rawDefaults?.draft) ?? standard,
      best: valid(rawDefaults?.best) ?? standard,
    },
  };
}
