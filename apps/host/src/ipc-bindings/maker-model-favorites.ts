import {
  PROVIDER_SHARE_FAVORITE_SOURCE_MAX_LENGTH,
  type RemoteModelFavorite,
} from '@cindy/device-link';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  applyHostModelFavorite,
  getHostModelFavorites,
  importHostModelFavoritesFromWindow,
} from '../agent/model-favorites.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

export interface MakerModelFavoritesDeps {
  assertWritable(): void;
  broadcastModelFavoritesChanged(): void;
  isOwnerCurrent?: (owner: HostIpcHandlerContext['owner']) => boolean;
  isOwnerBoundaryPending?: () => boolean;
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
  'maker:model-favorites:import-window': {
    'result[]': REMOTE_MODEL_FAVORITE_FIELDS,
  },
};

export function makerModelFavoritesIpcBindings(
  deps: MakerModelFavoritesDeps,
): Record<string, HostIpcBinding> {
  const isCurrent = (ctx?: HostIpcHandlerContext): boolean => {
    if (deps.isOwnerBoundaryPending?.()) return false;
    if (ctx?.owner && deps.isOwnerCurrent && !deps.isOwnerCurrent(ctx.owner)) return false;
    return true;
  };
  const assertWrite = (ctx?: HostIpcHandlerContext): void => {
    if (!isCurrent(ctx)) throwIpcError('OWNER_CHANGED', 'Active account changed');
    deps.assertWritable();
  };
  const localMaxProviderIdLength = { maxProviderIdLength: PROVIDER_SHARE_FAVORITE_SOURCE_MAX_LENGTH };
  return {
    'maker:model-favorites:apply': async ([mutation], ctx) => {
      assertWrite(ctx);
      const result = await applyHostModelFavorite(mutation, () => assertWrite(ctx), localMaxProviderIdLength);
      if (isCurrent(ctx)) deps.broadcastModelFavoritesChanged();
      return result;
    },
    'maker:model-favorites:get': async (_args, ctx) => {
      if (!isCurrent(ctx)) throwIpcError('OWNER_CHANGED', 'Active account changed');
      return getHostModelFavorites(localMaxProviderIdLength);
    },
    'maker:model-favorites:import-window': async ([items], ctx) => {
      if (!isCurrent(ctx)) throwIpcError('OWNER_CHANGED', 'Active account changed');
      const result = await importHostModelFavoritesFromWindow(items, () => assertWrite(ctx));
      if (result.changed && isCurrent(ctx)) deps.broadcastModelFavoritesChanged();
      return result.items;
    },
  };
}
