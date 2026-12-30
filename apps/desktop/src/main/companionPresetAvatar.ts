import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import { readFile as readMedia } from './cindy-media/blobStore.desktop.js';
import { LIVE_BLACK_CAT_AVATAR } from '../shared/botAvatarValue.js';

const PRESET_AVATAR_FILES: Readonly<Record<string, string>> = {
  'cindy://avatar/preset/cindy': 'companion-preset-avatars/cindy.png',
  [LIVE_BLACK_CAT_AVATAR]: 'companion-preset-avatars/cindy.png',
  'cindy://avatar/preset/dash': 'legacy-teammate-avatars/dash.png',
  'cindy://avatar/preset/lizi': 'legacy-teammate-avatars/lizi.png',
};

export async function readCompanionPresetAvatar(avatar: string): Promise<Buffer | undefined> {
  const key = avatar.toLowerCase();
  if (!Object.hasOwn(PRESET_AVATAR_FILES, key)) return undefined;
  const root = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources');
  return readFile(path.join(root, PRESET_AVATAR_FILES[key]));
}

export async function readCompanionAvatarForUpload(url: string) {
  if (url.startsWith('cindy-media://')) return readMedia(url);
  const buffer = await readCompanionPresetAvatar(url);
  return buffer ? { buffer, mimeType: 'image/png' } : null;
}
