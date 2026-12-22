import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';

import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { readModelVisibilityAdoption } from './modelVisibilityAdoption.js';

export function ownerDatabasePath(userDataDir: string, ownerId: string): string {
  return path.join(userDataDir, `${BRAND_IDENTITY.dbFilePrefix}-${ownerId}.db`);
}

export type ModelDefaultsProfileOrigin = 'new' | 'existing' | 'pending' | 'adopted-local';

function markerPath(dbFilePath: string): string {
  return `${dbFilePath}.model-defaults-origin.v1.json`;
}

export function readModelDefaultsProfileOrigin(dbFilePath: string): ModelDefaultsProfileOrigin {
  const adoption = readModelVisibilityAdoption(dbFilePath);
  if (adoption === 'adopted') return 'adopted-local';
  if (adoption === 'pending') return 'pending';
  try {
    const bytes = readBoundedFileNoFollowSync(markerPath(dbFilePath), 1_024);
    if (!bytes) return 'existing';
    const marker = JSON.parse(bytes.toString('utf-8'));
    return marker?.version === 1 && marker.origin === 'new' ? 'new' : 'existing';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'existing';
  }
  try {
    const filename = path.basename(dbFilePath);
    return fs.readdirSync(path.dirname(dbFilePath)).some((entry) => entry === filename
      || ['-wal', '-shm', '-journal', '.slimming-backup'].some((suffix) => entry === `${filename}${suffix}`)
      || entry.startsWith(`${filename}.bak.`) || entry.startsWith(`${filename}.corrupt`)) ? 'existing' : 'pending';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'pending' : 'existing';
  }
}

export function prepareModelDefaultsProfile(dbFilePath: string): void {
  if (readModelDefaultsProfileOrigin(dbFilePath) !== 'pending') return;
  const target = markerPath(dbFilePath);
  const temporary = `${target}.init-${process.pid}-${randomUUID()}`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  try {
    fs.writeFileSync(temporary, JSON.stringify({ version: 1, origin: 'new' }),
      { encoding: 'utf-8', flag: 'wx', mode: 0o600, flush: true });
    try {
      fs.linkSync(temporary, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!['EXDEV', 'EPERM', 'EOPNOTSUPP', 'ENOTSUP', 'ENOSYS'].includes(code ?? '')) throw error;
      if (fs.existsSync(target)) return;
      fs.renameSync(temporary, target);
    }
    let directory: number | undefined;
    try {
      directory = fs.openSync(path.dirname(target), 'r');
      fs.fsyncSync(directory);
    } catch (error) {
      if (process.platform !== 'win32') throw error;
    } finally {
      if (directory !== undefined) fs.closeSync(directory);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    try { fs.unlinkSync(temporary); } catch { }
  }
}
