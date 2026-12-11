import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs';

import { createLogger } from './logger';

const log = createLogger('canaryFlagStore');

const FLAG_FILE = 'canary-flag.json';

function getFlagPath(): string {
  return path.join(app.getPath('userData'), FLAG_FILE);
}

export function read(): boolean {
  try {
    const raw = fs.readFileSync(getFlagPath(), 'utf-8');
    const parsed = JSON.parse(raw) as { canary?: unknown };
    return parsed.canary === true;
  } catch {
    return false;
  }
}

export function readState(): boolean | null {
  let raw: string;
  try {
    raw = fs.readFileSync(getFlagPath(), 'utf-8');
  } catch (err) {
    return (err as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? false : null;
  }
  try {
    const parsed = JSON.parse(raw) as { canary?: unknown } | null;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.canary !== 'boolean') return null;
    return parsed.canary === true;
  } catch {
    return null;
  }
}

export function write(): void {
  try {
    fs.writeFileSync(getFlagPath(), JSON.stringify({ canary: true }));
  } catch (err) {
    log.error('write failed:', err);
  }
}

export function clear(): void {
  try {
    fs.unlinkSync(getFlagPath());
  } catch {
    return;
  }
}

export function sync(isCanary: boolean): void {
  if (isCanary) write();
  else clear();
}
