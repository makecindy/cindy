import fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { ipcMain } from 'electron';
import { ingestChatImageBuffer, ingestChatImageFromPath } from './cindy-media/chatAttachments';
import {
  createLightboxMediaHandlers,
  type LightboxMediaDeps,
  type LightboxOpenedLocalSource,
} from './lightboxMediaActions';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer';

const WINDOWS_ZONE_IDENTIFIER_SUFFIX = ':Zone.Identifier';
const MAX_ZONE_IDENTIFIER_BYTES = 64 * 1024;

async function readWindowsZoneIdentifier(
  absPath: string,
  expectedStat: { dev: bigint; ino: bigint },
): Promise<Buffer | null> {
  if (process.platform !== 'win32' || expectedStat.ino === 0n) return null;
  const matchesSource = async () => {
    const currentStat = await fs.promises.stat(absPath, { bigint: true }).catch(() => null);
    return (
      currentStat !== null &&
      currentStat.dev === expectedStat.dev &&
      currentStat.ino === expectedStat.ino
    );
  };
  if (!(await matchesSource())) return null;
  const zoneHandle = await fs.promises
    .open(`${absPath}${WINDOWS_ZONE_IDENTIFIER_SUFFIX}`, fs.constants.O_RDONLY)
    .catch(() => null);
  if (!zoneHandle) return null;
  try {
    if (!(await matchesSource())) return null;
    const zoneStat = await zoneHandle.stat({ bigint: true });
    if (zoneStat.size <= 0n || zoneStat.size > BigInt(MAX_ZONE_IDENTIFIER_BYTES)) {
      return null;
    }
    const buf = Buffer.allocUnsafe(MAX_ZONE_IDENTIFIER_BYTES + 1);
    let total = 0;
    while (total < buf.length) {
      const { bytesRead } = await zoneHandle.read(buf, total, buf.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total === 0 || total > MAX_ZONE_IDENTIFIER_BYTES) return null;
    return buf.subarray(0, total);
  } catch {
    return null;
  } finally {
    await zoneHandle.close().catch(() => undefined);
  }
}

export async function openNoFollowLocalSaveSource(absPath: string): Promise<LightboxOpenedLocalSource> {
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const handle = await fs.promises.open(absPath, fs.constants.O_RDONLY | noFollow);
  return {
    readStat: () => handle.stat({ bigint: true }),
    copyTo: async (targetPath) => {
      const sourceStat = await handle.stat({ bigint: true });
      const zoneBytes = await readWindowsZoneIdentifier(absPath, sourceStat);
      const createMode = Number(sourceStat.mode & 0o666n) | 0o600;
      const targetHandle = await fs.promises.open(
        targetPath,
        fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC,
        createMode,
      );
      let streamOwnsTarget = false;
      try {
        if (process.platform !== 'win32') {
          const targetStat = await targetHandle.stat({ bigint: true });
          const currentMode = Number(targetStat.mode & 0o777n);
          const restrictedMode = Number(targetStat.mode & (sourceStat.mode | 0o600n) & 0o666n);
          if (restrictedMode !== currentMode) {
            await targetHandle.chmod(restrictedMode);
          }
        }
        const writeStream = targetHandle.createWriteStream();
        streamOwnsTarget = true;
        await pipeline(
          handle.createReadStream({ autoClose: false, start: 0 }),
          writeStream,
        );
      } finally {
        if (!streamOwnsTarget) {
          await targetHandle.close().catch(() => undefined);
        }
      }
      if (zoneBytes) {
        await fs.promises
          .writeFile(`${targetPath}${WINDOWS_ZONE_IDENTIFIER_SUFFIX}`, zoneBytes)
          .catch(() => undefined);
      }
    },
    close: () => handle.close(),
  };
}

export function registerLightboxMediaIpc(deps: Omit<LightboxMediaDeps, 'cacheImageFromPath' | 'cacheImageFromBuffer'>): void {
  const lightboxMedia = createLightboxMediaHandlers({
    ...deps,
    cacheImageFromPath: ingestChatImageFromPath,
    cacheImageFromBuffer: ingestChatImageBuffer,
  });
  ipcMain.handle('media:open-with-default-app', (_event, params: { url: string }) =>
    lightboxMedia.openWithDefaultApp(params),
  );
  ipcMain.handle('media:save-as', (_event, params: { url: string; exactPath?: boolean }) =>
    lightboxMedia.saveAs(params),
  );
  ipcMain.handle('media:cache-for-session', (event, params: { url: string; sessionId: string }) => {
    assertTrustedAppRendererEvent(event);
    return lightboxMedia.cacheForSession(params);
  });
  ipcMain.handle('media:read-image-bytes', (event, params: { url: string }) => {
    assertTrustedAppRendererEvent(event);
    return lightboxMedia.readImageBytes(params);
  });
}
