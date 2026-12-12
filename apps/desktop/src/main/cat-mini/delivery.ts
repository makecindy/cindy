import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import type { MiniDeliverFile, MiniDeliverRequest, MiniTask } from '../../shared/catMini';
import { getActiveAppSession } from '../appSessionState';
import { sniffMediaMime } from '../cindy-media/sniffMediaMime';
import { delegatedHostAuth } from '../delegatedHostAuth';
import {
  cleanupOwnedUnpersistedStagedChatAttachments,
  stageLocalFileToCache,
} from '../file-browser/remote-file-cache';
import { isHostClientMode } from '../host-client-mode';
import { t } from '../i18n.desktop';
import { throwIpcError } from '../utils/ipcValidate';
import type { MiniTaskActions } from './tasks';

export function readCatOwner() {
  if (!isHostClientMode()) return getActiveAppSession();
  const auth = delegatedHostAuth.state;
  return {
    dataOwnerId: auth?.canEnterApp && !auth.ownerBoundaryPending ? auth.dataOwnerId : null,
    generation: auth?.ownerGeneration ?? -1,
  };
}

async function stageHostVoice(ownerId: string, voice: Uint8Array): Promise<MiniDeliverFile> {
  if (sniffMediaMime(voice) !== 'audio/wav')
    throwIpcError('INVALID_PARAMS', t('desktopCat.micFailed'));
  const name = 'voice-note.wav';
  const path = await stageLocalFileToCache({
    ownerId,
    suggestedName: name,
    expectedSize: BigInt(voice.byteLength),
    copyTo: (target) => writeFile(target, voice, { flag: 'wx', mode: 0o600 }),
  });
  return {
    id: randomUUID(),
    name,
    path,
    ext: '.wav',
    size: voice.byteLength,
    mimeType: 'audio/wav',
  };
}

export async function deliverCatMessage(
  row: MiniTask,
  text: string,
  voice: Uint8Array | undefined,
  owner: number,
  tasks: MiniTaskActions | undefined,
  current: () => boolean,
  relay: (request: MiniDeliverRequest) => Promise<void>,
): Promise<string> {
  const host = isHostClientMode();
  const { dataOwnerId, generation } = readCatOwner();
  if (!dataOwnerId || owner !== generation || !current())
    throwIpcError('OWNER_CHANGED', t('deviceLinkSendScope.invalid'));
  if (!row.local && !row.deviceId) throwIpcError('INVALID_TARGET', t('desktopCat.unavailable'));
  if (!host && row.local) {
    if (!tasks) throwIpcError('PRECONDITION_FAILED', t('desktopCat.notReady'));
    return tasks.send(row.id, text, voice);
  }
  let file: MiniDeliverFile | undefined;
  if (voice) {
    if (host) file = await stageHostVoice(dataOwnerId, voice);
    else if (tasks) file = await tasks.storeVoice(voice);
    else throwIpcError('PRECONDITION_FAILED', t('desktopCat.notReady'));
  }
  if (!current()) {
    if (host && file)
      await cleanupOwnedUnpersistedStagedChatAttachments({
        ownerId: dataOwnerId,
        filePaths: [file.path],
      });
    throwIpcError('OWNER_CHANGED', t('deviceLinkSendScope.invalid'));
  }
  await relay({
    owner,
    sessionId: row.id,
    local: row.local,
    deviceId: row.deviceId ?? null,
    text,
    file,
  });
  return row.id;
}
