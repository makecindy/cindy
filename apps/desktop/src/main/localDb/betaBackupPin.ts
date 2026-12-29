import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from '../logger';

const log = createLogger('betaBackupPin');
const PIN_INFIX = '.beta-backup-pin.';
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3}Z)$/;
let enabled = () => false;

export function configureBetaBackupPin(isEnabled: () => boolean): void {
  enabled = isEnabled;
}

export function betaBackupPinEnabled(): boolean {
  try {
    return enabled();
  } catch {
    log.warn('[localDb] beta backup pin configuration unavailable');
    return false;
  }
}

export function parseBackupTimestamp(value: string): number | null {
  const parts = TIMESTAMP.exec(value);
  if (!parts) return null;
  const time = Date.parse(`${parts[1]}:${parts[2]}:${parts[3]}.${parts[4]}`);
  return Number.isFinite(time) && new Date(time).toISOString().replace(/[:.]/g, '-') === value ? time : null;
}

function pinNames(dbPath: string, entries: string[]): string[] {
  const prefix = path.basename(dbPath) + PIN_INFIX;
  return entries.filter(name => name.startsWith(prefix) && parseBackupTimestamp(name.slice(prefix.length)) !== null);
}

export function findPinnedBetaBackup(dbPath: string, entries: string[]): string | null {
  const base = path.basename(dbPath);
  for (const name of pinNames(dbPath, entries)) {
    const backup = base + '.bak.' + name.slice(base.length + PIN_INFIX.length);
    if (entries.includes(backup)) return path.join(path.dirname(dbPath), backup);
  }
  return null;
}

export function hasPinnedBetaBackup(dbPath: string): boolean {
  try {
    return findPinnedBetaBackup(dbPath, fs.readdirSync(path.dirname(dbPath))) !== null;
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? String(err.code) : undefined;
    if (code !== 'ENOENT') {
      log.warn('[localDb] beta backup pin inspection failed', { code: code ?? 'UNKNOWN' });
    }
    return false;
  }
}

export function needsBetaBackupPin(dbPath: string): boolean {
  if (!betaBackupPinEnabled()) return false;
  return !hasPinnedBetaBackup(dbPath);
}

export function pinFirstBetaBackup(dbPath: string, backupPath: string): void {
  if (!betaBackupPinEnabled()) return;
  try {
    const prefix = dbPath + '.bak.';
    const timestamp = backupPath.slice(prefix.length);
    if (!backupPath.startsWith(prefix) || parseBackupTimestamp(timestamp) === null) return;
    const entries = fs.readdirSync(path.dirname(dbPath));
    if (!entries.includes(path.basename(backupPath)) || findPinnedBetaBackup(dbPath, entries)) return;
    fs.writeFileSync(dbPath + PIN_INFIX + timestamp, '', { flag: 'wx', mode: 0o600 });
  } catch {
    log.warn('[localDb] beta backup pin unavailable');
  }
}

export function releaseBetaBackupPin(dbPath: string): void {
  try {
    const dir = path.dirname(dbPath);
    for (const name of pinNames(dbPath, fs.readdirSync(dir))) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (stat.isFile() && stat.size === 0) fs.unlinkSync(file);
    }
  } catch {
    log.warn('[localDb] beta backup pin release failed');
  }
}
