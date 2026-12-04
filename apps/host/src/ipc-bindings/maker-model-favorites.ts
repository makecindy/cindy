/**
 * Host IPC bindings for the `maker-model-favorites` registry family:
 * - `maker:model-favorites:apply`
 * - `maker:model-favorites:get`
 *
 * Delegates directly to Host's `model-favorites.ts` owner-scoped store and emits
 * `MODEL_FAVORITES_CHANGED` on successful writes.
 */

import type { RemoteModelFavorite } from '@cindy/device-link';
import { applyHostModelFavorite, getHostModelFavorites } from '../agent/model-favorites.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

export interface MakerModelFavoritesDeps {
  assertWritable(): void;
  broadcastModelFavoritesChanged(): void;
}

const REMOTE_MODEL_FAVORITE_FIELDS = {
  uid: 'required',
  providerId: 'required',
  modelId: 'required',
  agent: 'required',
  effort: 'optional',
  fast: 'optional',
} as const satisfies ResultFields<RemoteModelFavorite>;

export const MAKER_MODEL_FAVORITES_RESULT_FIELDS: HostIpcResultFields = {
  'maker:model-favorites:apply': {
    'result[]': REMOTE_MODEL_FAVORITE_FIELDS,
  },
  'maker:model-favorites:get': {
    'result[]': REMOTE_MODEL_FAVORITE_FIELDS,
  },
};

export function makerModelFavoritesIpcBindings(
  deps: MakerModelFavoritesDeps,
): Record<string, HostIpcBinding> {
  return {
    'maker:model-favorites:apply': async ([mutation]) => {
      deps.assertWritable();
      const result = await applyHostModelFavorite(mutation, deps.assertWritable);
      deps.broadcastModelFavoritesChanged();
      return result;
    },
    'maker:model-favorites:get': async () => {
      return getHostModelFavorites();
    },
  };
}
