import { promises as fsp } from 'node:fs';
import {
  buildAttachmentOssRef,
  parsePeerAttachmentRef,
  FILE_PEER_MAX_BYTES,
} from '@cindy/device-link';

import { app } from 'electron';

import { onAppSessionInvalidated } from '../appSessionState.js';
import { remoteInvoke } from '../device-link/index.js';
import { tryUploadPeerAttachment } from '../device-link/filePeer.js';
import { MAX_MEDIA_BYTES, removeRemote, uploadLocalFile } from '../device-link/mediaTransfer.desktop.js';
import { createLogger } from '../logger.js';
import {
  __dirExportCoreTesting,
  getDirExportStatus,
  startDirExport,
  type DirExportCaller,
  type DirExportDeps,
  type DirExportScopeOptions,
  type DirExportStatus,
} from './dirExportCore.js';

const log = createLogger('file-browser/dir-export');

export {
  getDirExportStatus,
  startDirExport,
  type DirExportCaller,
  type DirExportDeps,
  type DirExportScopeOptions,
  type DirExportStatus,
};

export function createDirExportDeps(): DirExportDeps {
  return {
    tempRoot: () => app.getPath('temp'),
    maxPartBytes: Math.min(FILE_PEER_MAX_BYTES, MAX_MEDIA_BYTES),
    removeRemote: (key) => void removeRemote(key).catch(() => undefined),
    onInvalidated: onAppSessionInvalidated,
    warn: (message, meta, err) => log.warn(message, meta, err),
    sendPart: async (controller, file, onProgress, signal, assertCurrent) => {
      assertCurrent?.();
      const peer = await tryUploadPeerAttachment(
        controller,
        file,
        'application/x-tar',
        (deviceId, channel, args) => remoteInvoke(deviceId, channel, args),
        onProgress,
        signal,
      );
      if (peer) {
        assertCurrent?.();
        const parsed = parsePeerAttachmentRef(peer);
        if (!parsed) throw new Error('DIR_EXPORT_TRANSFER_FAILED');
        return { ref: peer, size: parsed.size, sha256: parsed.sha256 };
      }
      assertCurrent?.();
      onProgress(0);
      const up = await uploadLocalFile(file, {
        maxBytes: (await fsp.stat(file)).size,
        onProgress,
        signal,
        assertCurrent,
      });
      return {
        ref: buildAttachmentOssRef({ ossKey: up.key, size: up.size, sha256: up.sha256 }),
        size: up.size,
        sha256: up.sha256,
        ossKey: up.key,
      };
    },
  };
}

export const __dirExportTesting = __dirExportCoreTesting;
