import fs from 'node:fs';
import path from 'node:path';

export const DEVICE_LINK_SETTINGS_FILE = 'device-link-settings.json';

const ELECTRON_SINGLETON_ENTRY = /^Singleton(?:Cookie|Lock|Socket)$/;

function isUnusedDir(dir: string): boolean {
  try {
    return fs.readdirSync(dir).every((entry) => ELECTRON_SINGLETON_ENTRY.test(entry));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

export function isUnusedProfileDir(dir: string, knownProfileDirNames: readonly string[] = []): boolean {
  if (!isUnusedDir(dir)) return false;
  const parent = path.dirname(dir);
  const own = path.basename(dir);
  return knownProfileDirNames.every((name) => name === own || !fs.existsSync(path.join(parent, name)));
}

export function seedNewProfileDeviceLinkSettings(dir: string): boolean {
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(
      path.join(dir, DEVICE_LINK_SETTINGS_FILE),
      JSON.stringify({ remoteControlEnabled: true }, null, 2),
      { encoding: 'utf-8', flag: 'wx', mode: 0o600 },
    );
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
}
