import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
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

export function readLiveBlackCatPortrait() {
  return readCompanionPresetAvatar(LIVE_BLACK_CAT_AVATAR);
}
