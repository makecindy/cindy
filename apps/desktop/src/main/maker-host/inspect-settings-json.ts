import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';

export type SettingsJsonInspection<T> =
  | { status: 'ready'; value: T; raw: Record<string, unknown>; missing: boolean }
  | { status: 'unreadable' };

export function isSettingsRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function settingsErrorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && /^E[A-Z0-9_]{1,40}$/.test(code) ? code : 'UNKNOWN';
}

export function readSettingsRecord(file: string, valid: (raw: Record<string, unknown>) => boolean) {
  const bytes = fs.readFileSync(file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  const value = isSettingsRecord(parsed) ? parsed : null;
  return { value, bytes, damaged: !value || !valid(value) };
}

export function checkSettingsBeforeSave(file: string, source?: { bytes: Buffer; damaged: boolean }): void {
  if (source ? !fs.readFileSync(file).equals(source.bytes) : fs.existsSync(file)) throw new Error('Settings changed before save');
  if (!source?.damaged) return;
  const { bytes } = source;
  const backup = file + '.corrupt-' + createHash('sha256').update(bytes).digest('hex');
  try {
    fs.copyFileSync(file, backup, fs.constants.COPYFILE_EXCL);
  } catch (error) {
    if (settingsErrorCode(error) !== 'EEXIST') throw error;
  }
  if (!fs.readFileSync(backup).equals(bytes) || !fs.readFileSync(file).equals(bytes)) throw new Error('Settings changed during save');
}

export function inspectSettingsJson<T>(
  filePath: string,
  normalize: (raw: Record<string, unknown>) => T,
  maxBytes = 1024 * 1024,
): SettingsJsonInspection<T> {
  try {
    let raw: Record<string, unknown> = {};
    let missing = false;
    try {
      const bytes = readBoundedFileNoFollowSync(filePath, maxBytes);
      if (bytes === null) return { status: 'unreadable' };
      const parsed: unknown = JSON.parse(bytes.toString('utf8'));
      if (!isSettingsRecord(parsed)) return { status: 'unreadable' };
      raw = parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { status: 'unreadable' };
      missing = true;
    }
    return { status: 'ready', value: normalize(raw), raw, missing };
  } catch {
    return { status: 'unreadable' };
  }
}

export function settingsHasPath(raw: unknown, segments: readonly (string | number)[]): boolean {
  let current: unknown = raw;
  for (const segment of segments) {
    if (current === null || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, segment)) return false;
    current = (current as Record<string, unknown>)[segment];
  }
  return true;
}
