import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import type { DbClient } from '../client/DbClient.js';
import { createLogger } from '../../logger.js';
import { storeTeammateAvatarImage, validateBotAvatarBuffer } from './botAvatarSelection.js';

const log = createLogger('legacy-teammate-avatar');
const legacyFiles: Record<string, string> = {
  'cindy://avatar/preset/dash': 'dash.png',
  'cindy://avatar/preset/lizi': 'lizi.png',
};

export async function migrateLegacyTeammateAvatar(
  client: Pick<DbClient, 'drizzle' | 'tx'>,
  profile: { id: string; avatar: string; currentVersion: number },
  assertCurrent: () => void,
): Promise<boolean> {
  const filename = legacyFiles[profile.avatar.trim().toLowerCase()];
  if (!filename) return false;
  try {
    assertCurrent();
    const root = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources');
    const buffer = await fs.readFile(path.join(root, 'legacy-teammate-avatars', filename));
    const written = await storeTeammateAvatarImage({ buffer, mimeType: validateBotAvatarBuffer(buffer) }, client.drizzle, assertCurrent);
    await client.tx('bots.updateProfile', {
      id: profile.id, avatar: written.url,
      expectedAvatar: profile.avatar, expectedCurrentVersion: profile.currentVersion,
      identitySource: '', capabilitiesJson: '{}', profileContentChanged: false,
      botAvatarRef: { id: randomUUID(), hash: written.hash, createdAt: Date.now() },
      preserveUpdatedAt: true, now: Date.now(),
    });
    assertCurrent();
  } catch (error) {
    assertCurrent();
    log.warn('legacy avatar migration deferred', { error: error instanceof Error ? error.name : typeof error });
  }
  return true;
}
