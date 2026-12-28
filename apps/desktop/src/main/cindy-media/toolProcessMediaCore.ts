import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { isLooseBase64Chars, parseBase64DataUrl } from '@cindy/maker-shared';
import type { NativeToolMedia, ProcessMediaRef } from '@cindy/maker-shared/tool-process-media';
import { isProcessMediaUrl } from '@cindy/maker-shared/tool-process-media';
import type { createMediaIngest } from './ingestCore';
import type { materializeSshRemoteMedia } from '../file-browser/ssh-media';
import { sniffMediaMime } from './sniffMediaMime';
import type { LedgerDb } from './ledger';
import { createLogger } from '../logger';

const log = createLogger('tool-process-media');
const MAX_COMMAND_IMAGES = 6;
const MAX_COMMAND_IMAGE_BYTES = 32 * 1024 * 1024;
export interface ToolMediaOrigin {
  workdir: string;
  remoteHostId: string | null;
}

export interface ToolMediaPorts {
  ingestMedia: ReturnType<typeof createMediaIngest>['ingestMedia'];
  materializeSshRemoteMedia: typeof materializeSshRemoteMedia;
  shrinkCommandImage: (buffer: Buffer, mimeType: string) => Promise<{ bytes: Buffer; contentType: string } | null>;
}
export function createToolProcessMedia(ports: ToolMediaPorts) {
  const { ingestMedia, materializeSshRemoteMedia, shrinkCommandImage } = ports;
  return async function materializeToolProcessMedia(
    items: NativeToolMedia[],
    db: LedgerDb,
    assertStillValid: () => void,
    origin?: ToolMediaOrigin,
    onStoredFromBytes?: (url: string) => void,
  ): Promise<ProcessMediaRef[]> {
    const result: ProcessMediaRef[] = [];
    const commandImages = new Set<string>();
    for (const item of items) {
      assertStillValid();
      if (item.createdAfter !== undefined) {
        if (!item.path || origin?.remoteHostId || commandImages.size >= MAX_COMMAND_IMAGES) continue;
        const stat = await fs.stat(item.path).catch(() => null);
        assertStillValid();
        if (!stat?.isFile() || stat.mtimeMs < item.createdAfter || stat.size > MAX_COMMAND_IMAGE_BYTES) continue;
      }
      try {
        if (item.url && isProcessMediaUrl(item.url)) {
          result.push({ kind: item.kind, url: item.url });
          continue;
        }
        const parsedDataUrl = item.url
          ? parseBase64DataUrl(item.url, /^data:((?:image|video)\/[a-zA-Z0-9.+-]+);base64$/, {
            allowLineTerminators: true,
          })
          : null;
        const dataUrl = parsedDataUrl && isLooseBase64Chars(parsedDataUrl.payload, { allowWhitespace: true })
          ? parsedDataUrl
          : null;
        const encoded = item.data ?? dataUrl?.payload;
        const sourcePath =
          item.path ?? (item.url?.startsWith('file:') ? fileURLToPath(item.url) : undefined);
        let buffer: Buffer;
        if (encoded) buffer = Buffer.from(encoded, 'base64');
        else if (sourcePath) {
          let localPath = sourcePath;
          if (origin?.remoteHostId) {
            const remote = await materializeSshRemoteMedia(
              { workdir: origin.workdir, remoteHostId: origin.remoteHostId },
              `xdt-file://?path=${encodeURIComponent(sourcePath)}`,
            );
            assertStillValid();
            if (!remote.ok) continue;
            localPath = remote.cachePath;
          }
          buffer = await fs.readFile(localPath);
        } else continue;
        assertStillValid();
        const mimeType = sniffMediaMime(buffer, item.mimeType ?? dataUrl?.header[1]);
        if (!mimeType?.startsWith(item.kind + '/')) continue;
        const preview = item.createdAfter === undefined ? null : await shrinkCommandImage(buffer, mimeType);
        assertStillValid();
        const media = await ingestMedia({
          buffer: preview?.bytes ?? buffer, mimeType: preview?.contentType ?? mimeType, refs: [], assertStillValid,
        }, db);
        if (encoded) onStoredFromBytes?.(media.url);
        result.push({
          kind: item.kind, url: media.url,
          ...(item.createdAfter !== undefined ? { source: 'command' as const } : {}),
        });
        if (item.createdAfter !== undefined) commandImages.add(media.url);
      } catch {
        assertStillValid();
        log.warn('Native tool attachment could not be stored', { kind: item.kind });
      }
    }
    return [...new Map(result.map((item) => [item.kind + ':' + item.url, item])).values()];
  }
}
