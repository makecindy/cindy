import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs';

import { resolveAttachedServiceProfile } from './attachedClientDataCore.js';
import { recoveryFailure } from './handoverFailureCore.js';
import { createLogger } from './logger';
import { atomicWriteFileSync } from './utils/atomicWriteFile.js';
import { readBoundedFileNoFollowSync } from './utils/readBoundedFile.js';

const log = createLogger('canaryFlagStore');

const FLAG_FILE = 'canary-flag.json';
const MAX_FLAG_BYTES = 4096;

function getFlagPath(): string {
  return path.join(resolveAttachedServiceProfile(app.getPath('userData')), FLAG_FILE);
}

export function read(): boolean {
  return readState() === true;
}

export function readState(): boolean | null {
  let bytes: Buffer | null;
  try {
    bytes = readBoundedFileNoFollowSync(getFlagPath(), MAX_FLAG_BYTES);
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? false : null;
  }
  if (bytes === null) return null;
  try {
    const parsed = JSON.parse(bytes.toString('utf8')) as { canary?: unknown } | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.canary !== 'boolean') return null;
    return parsed.canary === true;
  } catch {
    return null;
  }
}

export function write(): void {
  try {
    const file = getFlagPath();
    atomicWriteFileSync(file, JSON.stringify({ canary: true }), {
      beforeWrite: () => {
        if (getFlagPath() !== file) throw recoveryFailure('DIRECTORY');
      },
    });
  } catch (err) {
    log.error('write failed:', err);
  }
}

export function clear(): void {
  try {
    const file = getFlagPath();
    if (getFlagPath() !== file) throw recoveryFailure('DIRECTORY');
    fs.unlinkSync(file);
  } catch {
    return;
  }
}

export function sync(isCanary: boolean): void {
  if (isCanary) write();
  else clear();
}
