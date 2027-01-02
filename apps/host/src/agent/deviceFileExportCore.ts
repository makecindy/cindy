import { randomUUID } from 'node:crypto';
import type { SearcherLogger } from '@cindy/file-browser-core';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { resolveCompatMp4ForFile } from '../../../desktop/src/main/device-link/videoCompatCacheCore.js';
import { createFileExports, type FileExportRequest, type FileExportScope } from '../../../desktop/src/main/file-browser/exportUploadCacheCore.js';

export const DEVICE_FILE_EXPORT_NOTES = {
  life: 'An upload belongs to the link, sign-in, account and hold generation it was asked under. When any of them ends, the upload stops at its next chunk, its remote copy is removed unless another account is active by then, and its transfer id is unknown from then on, also to the same device on a new link.',
  reuse: 'A finished or running upload is only offered again to the same device on the same link.',
  reader: 'Only the device that started a transfer can read its progress and the key of its remote copy.',
};

export type DeviceFileUpload = FileExportScope['upload'];
interface Scope extends FileExportScope { readonly peer: string }

export function createDeviceFileExports({ logger, upload }: { logger: SearcherLogger; upload: DeviceFileUpload }) {
  const links = new Map<string, { id: string; live(): boolean }>();
  const exports = createFileExports<Scope>((transferId, error) =>
    logger.warn('device file upload failed', { transferId, error: String(error) }));
  const live = (check: () => void) => { try { check(); return true; } catch { return false; } };

  return {
    start(peer: string, workdir: string, args: FileExportRequest, assertCurrent: () => void) {
      let link = links.get(peer);
      if (!link?.live()) links.set(peer, link = { id: randomUUID(), live: () => live(assertCurrent) });
      return exports.start(workdir, args, () => ({
        peer, assertCurrent, upload, ownerScope: activeOwnerScopeKey(), dedupScope: [peer, link.id],
        resolveCompat: file => resolveCompatMp4ForFile(file, undefined),
      }));
    },
    status: (peer: string, transferId: string | undefined) =>
      exports.status(transferId, scope => scope.peer === peer && live(scope.assertCurrent)),
  };
}
