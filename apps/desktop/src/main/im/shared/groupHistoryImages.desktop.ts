import { resolveSafe } from '../../cindy-media/blobStore.desktop.js';
import { integrationCacheGet, integrationCachePut } from '../../cindy-media/integrationCache.js';
import { readOfficialGroupImage } from '../../hook-control/groupImageBridge.js';
import {
  readGroupHistoryImage as readImage, resolveGroupHistoryImageFile as resolveFile,
  type GroupHistoryImageReadArgs,
} from './groupHistoryImages.js';

const ports = {
  resolveSafe: (...args: Parameters<typeof resolveSafe>) => resolveSafe(...args),
  integrationCacheGet: (...args: Parameters<typeof integrationCacheGet>) => integrationCacheGet(...args),
  integrationCachePut: (...args: Parameters<typeof integrationCachePut>) => integrationCachePut(...args),
  readOfficialGroupImage: (...args: Parameters<typeof readOfficialGroupImage>) => readOfficialGroupImage(...args),
};

export const resolveGroupHistoryImageFile = (args: GroupHistoryImageReadArgs) => resolveFile(ports, args);
export const readGroupHistoryImage = (args: GroupHistoryImageReadArgs) => readImage(ports, args);
