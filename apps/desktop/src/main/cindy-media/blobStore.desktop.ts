import { app } from 'electron';
import { resolveBusinessUserDataDir } from '../attachedClientDataCore.js';
import { createBlobStore } from './blobStore';
export type { BlobScope, WrittenBlob, BlobSource, BlobFileEntry, BlobDirListing } from './blobStore';

export const {
  getBlobsRoot,
  blobUrl,
  extForMime,
  supportedMime,
  mimeForExt,
  writeBlob,
  resolveSafe,
  resolveHashRef,
  parseBlobUrl,
  readFile,
  parseClientWallpaperUrl,
  readClientWallpaperFile,
  openClientWallpaperVideo,
  parseOrgSplashUrl,
  readOrgSplashFile,
  hasContainedBlobSync,
  openBlobFile,
  listBlobFiles,
  deleteBlobFile,
  listStaleTmpFiles,
  cleanupTmpFiles,
} = createBlobStore({ getUserDataDir: () => resolveBusinessUserDataDir(app.getPath('userData')) });
