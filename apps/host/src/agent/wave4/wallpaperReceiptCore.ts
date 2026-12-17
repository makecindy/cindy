import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import manifest from '../../../../desktop/src/shared/wallpaper-video-manifest.json';
import { matchesWallpaperVideo } from '../../../../desktop/src/main/wallpaperAssetCore.js';
import { readBoundedFileNoFollowWithStat } from '../../../../desktop/src/main/utils/readBoundedFile.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { hostBlobStore } from '../../media-store.js';

const scope = 'client-wallpaper';

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Wallpaper cache changed');
}

function identity(stat: BigIntStats) {
  if (!stat.isFile() || !stat.ino || stat.nlink !== 1n) changed();
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].join('/');
}

export function createWallpaperReceipts(profile: string) {
  const physicalProfile = realpathSync.native(profile);
  const cache = createBlobStore({ getUserDataDir: () => physicalProfile });
  const root = cache.getBlobsRoot(scope);
  const reads = new Map<string, Promise<string>>();

  async function attest(file: string, asset: { sha256: string; bytes: number }) {
    const result = await readBoundedFileNoFollowWithStat(file, asset.bytes, {
      containWithin: root, rejectHardLinks: true, nonBlocking: true,
    });
    if (!result || !matchesWallpaperVideo(result.bytes, asset)) changed();
    return identity(result.stat);
  }

  return async (id: unknown, kind: 'image' | 'video', url: unknown) => {
    if (typeof id !== 'string' || !Object.hasOwn(manifest, id)) changed();
    const entry = manifest[id as keyof typeof manifest];
    const asset = kind === 'image' ? entry.image : 'sha256' in entry ? entry : null;
    const ext = kind === 'image' ? '.webp' : '.mp4';
    if (entry.delivery !== 'cdn' || !asset || url !== hostBlobStore.blobUrl(asset.sha256, ext, scope)) changed();
    const { absPath } = cache.resolveHashRef(asset.sha256, ext, scope);
    const currentPath = () => realpathSync.native(getUserDataDir()) === physicalProfile &&
      realpathSync.native(absPath) === absPath;
    if (!currentPath()) changed();
    let read = reads.get(absPath);
    if (!read) {
      read = attest(absPath, asset).finally(() => reads.delete(absPath));
      reads.set(absPath, read);
    }
    const stamp = await read;
    return () => {
      try {
        return currentPath() && identity(lstatSync(absPath, { bigint: true })) === stamp;
      } catch {
        return false;
      }
    };
  };
}
