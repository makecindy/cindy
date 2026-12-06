import { useReducer, useRef } from 'react';
import { useModelGroupFavorites } from '@/features/model-groups/modelGroupFavorites';
import { getModelEngineOverride, type ModelEngine } from '@/state/modelEnginePrefs';
import { useModelFavorites, type ModelFavoriteItem } from '@/state/modelFavorites';
import { normalizeModelConfigCopy, modelConfigCopyIdentity } from '@/state/modelConfigCopy';
import { useRemoteModelFavorites, type FavoriteStore } from '@/state/useRemoteModelFavorites';
import type { ModelMemoryAccessors } from './ModelSelector';

export interface ModelPickerPreferenceStore {
  engines: {
    get(providerId: string, modelId: string): ModelEngine | undefined;
    set(providerId: string, modelId: string, engine: ModelEngine): void;
    clear(providerId: string, modelId: string): void;
  };
  enginesForLocation?: (agentDeviceId: string | null) => ModelPickerPreferenceStore['engines'];
  favorites: { items: readonly ModelFavoriteItem[]; store: FavoriteStore };
  /** 仅留在本弹窗/选模草稿里的智能路由收藏副本；不写入全局 localStorage。 */
  modelGroupFavorites?: {
    items: readonly string[];
    toggle(id: string): void;
  };
  memory: ModelMemoryAccessors;
  memoryForLocation?: (agentDeviceId: string | null) => ModelMemoryAccessors;
}

const MAX_TRANSIENT_MODEL_GROUP_FAVORITES = 64;

/** A picker request may read favorites, but every edit stays in its own draft. */
export function useTransientModelPickerPreferences(
  deviceId?: string, { inheritEngines = true }: { inheritEngines?: boolean } = {},
): ModelPickerPreferenceStore {
  const localFavorites = useModelFavorites();
  const remoteFavorites = useRemoteModelFavorites(deviceId);
  const sourceFavorites = deviceId ? remoteFavorites.items : localFavorites;
  const sourceModelGroupFavorites = useModelGroupFavorites();
  const [, refresh] = useReducer((value: number) => value + 1, 0);
  const draft = useRef({
    engines: new Map<string, ModelEngine | undefined>(),
    efforts: new Map<string, ReturnType<ModelMemoryAccessors['getEffort']>>(),
    fast: new Map<string, ReturnType<ModelMemoryAccessors['getFast']>>(),
    favorites: null as ModelFavoriteItem[] | null,
    modelGroupFavorites: null as string[] | null,
  }).current;
  const key = (...parts: string[]) => JSON.stringify(parts);
  const favorites = () => draft.favorites ?? sourceFavorites;
  const modelGroupFavorites = () => draft.modelGroupFavorites ?? sourceModelGroupFavorites;
  const editFavorites = (items: ModelFavoriteItem[]) => {
    draft.favorites = items;
    refresh();
  };
  const toggleTransientModelGroupFavorite = (id: string) => {
    const current = modelGroupFavorites();
    draft.modelGroupFavorites = current.includes(id)
      ? current.filter((item) => item !== id)
      : [...current, id].slice(-MAX_TRANSIENT_MODEL_GROUP_FAVORITES);
    refresh();
  };
  const memoryForLocation = (agentDeviceId: string | null): ModelMemoryAccessors => ({
    getEffort: (agent, providerId, modelId) => draft.efforts.get(key(agentDeviceId ?? '', agent, providerId, modelId)),
    setEffort: (agent, providerId, modelId, effort) => {
      draft.efforts.set(key(agentDeviceId ?? '', agent, providerId, modelId), effort);
      refresh();
    },
    clearEffort: (agent, providerId, modelId) => {
      draft.efforts.delete(key(agentDeviceId ?? '', agent, providerId, modelId));
      refresh();
    },
    getFast: (agent, providerId, modelId) => draft.fast.get(key(agentDeviceId ?? '', agent, providerId, modelId)),
    setFast: (agent, providerId, modelId, fast) => {
      draft.fast.set(key(agentDeviceId ?? '', agent, providerId, modelId), fast);
      refresh();
    },
    clearFast: (agent, providerId, modelId) => {
      draft.fast.delete(key(agentDeviceId ?? '', agent, providerId, modelId));
      refresh();
    },
  });
  const enginesForLocation = (agentDeviceId: string | null): ModelPickerPreferenceStore['engines'] => ({
    get: (providerId, modelId) => {
      const id = key(agentDeviceId ?? '', providerId, modelId);
      if (!draft.engines.has(id))
        draft.engines.set(id, !agentDeviceId && !deviceId && inheritEngines ? getModelEngineOverride(providerId, modelId) : undefined);
      return draft.engines.get(id);
    },
    set: (providerId, modelId, engine) => {
      draft.engines.set(key(agentDeviceId ?? '', providerId, modelId), engine);
      refresh();
    },
    clear: (providerId, modelId) => {
      draft.engines.set(key(agentDeviceId ?? '', providerId, modelId), undefined);
      refresh();
    },
  });
  return {
    engines: enginesForLocation(null),
    enginesForLocation,
    memory: memoryForLocation(null),
    memoryForLocation,
    modelGroupFavorites: {
      items: modelGroupFavorites(),
      toggle: toggleTransientModelGroupFavorite,
    },
    favorites: {
      items: favorites(),
      store: {
        get: (uid) => favorites().find((item) => item.uid === uid),
        add: (config) => {
          const normalized = normalizeModelConfigCopy(config);
          if (!normalized || favorites().some((item) =>
            modelConfigCopyIdentity(item) === modelConfigCopyIdentity(normalized))) return;
          editFavorites([...favorites(), { ...normalized, uid: crypto.randomUUID() }]);
        },
        update: (uid, patch) => {
          editFavorites(favorites().map((item) => {
            if (item.uid !== uid) return item;
            const normalized = normalizeModelConfigCopy({ ...item, ...patch });
            return normalized ? { ...normalized, uid } : item;
          }));
        },
        remove: (uid) => editFavorites(favorites().filter((item) => item.uid !== uid)),
      },
    },
  };
}
